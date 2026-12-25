import {parseLockFile, PaketLock} from './lock-parser';
import {parseDependenciesFile, PaketDependencies, NugetDependency} from './dependencies-parser';
import * as path from 'path';
import * as fs from 'fs';
import {InvalidUserInputError, OutOfSyncError} from './errors';

const DEV_GROUPS = ['build', 'test', 'tests'];
const SUPPORTED_SOURCES = ['nuget'];
const FREQUENCY_THRESHOLD = 100;

export {InvalidUserInputError, OutOfSyncError};

export interface DepTree {
  name: string;
  version: string;
  dependencies: {
    [dep: string]: DepTree;
  };
  depType?: DepType;
  hasDevDependencies?: boolean;
  targetFrameworks?: string[];
  missingLockFileEntry?: boolean;
}

export enum DepType {
  prod = 'prod',
  dev = 'dev',
}

interface FlatDependency {
  name: string;
  version: string;
  dependencies: string[];
  depType: DepType;
  root: boolean;
  refs: number;
  resolved: boolean;
}

export async function buildDepTreeFromFiles(
  root: string,
  manifestFilePath: string,
  lockFilePath: string,
  includeDev = false,
  strict = true,
): Promise<DepTree> {
  const manifestFileFullPath = path.resolve(root, manifestFilePath);
  const lockFileFullPath = path.resolve(root, lockFilePath);

  if (!fs.existsSync(manifestFileFullPath)) {
    throw new InvalidUserInputError('Target file paket.dependencies not found at ' +
      `location: ${manifestFileFullPath}`);
  }
  if (!fs.existsSync(lockFileFullPath)) {
    throw new InvalidUserInputError('Lockfile not found at location: ' +
      lockFileFullPath);
  }

  const manifestFileContents = fs.readFileSync(manifestFileFullPath, 'utf-8');
  const lockFileContents = fs.readFileSync(lockFileFullPath, 'utf-8');

  return {
    dependencies: await buildDepTree(manifestFileContents, lockFileContents, includeDev, strict),
    name: path.basename(path.dirname(manifestFileFullPath)),
    version: '',
  } as DepTree;
}

async function buildDepTree(
  manifestFileContents: string,
  lockFileContents: string,
  includeDev: boolean = false,
  strict: boolean = true,
): Promise<{ [dep: string]: DepTree }> {
  const manifestFile = parseDependenciesFile(manifestFileContents);
  const lockFile = parseLockFile(lockFileContents);

  const groups = new Map<string, GroupDependencies>();
  const groupFor = (name: string | null) => {
    const key = (name || '').toLowerCase();
    let entry = groups.get(key);
    if (!entry) {
      entry = { isDev: false, dependencies: new Map() };
      groups.set(key, entry);
    }
    return entry;
  };

  for (const group of manifestFile) {
    const isDev = isDevGroup(group.name);
    const entry = groupFor(group.name);
    entry.isDev = entry.isDev || isDev;
    collectRootDeps(group, entry.dependencies, isDev);
  }

  for (const group of lockFile.groups) {
    const isDev = isDevGroup(group.name);
    const entry = groupFor(group.name);
    entry.isDev = entry.isDev || isDev;
    collectResolvedDeps(group, entry.dependencies, isDev);
  }

  const dependencies = {} as { [dep: string]: DepTree };
  const frequentSubTree: DepTree = {
    name: 'meta-common-packages',
    version: 'meta',
    dependencies: {},
  };

  for (const entry of groups.values()) {
    if (!includeDev && entry.isDev) {
      continue;
    }

    const dependenciesMap = entry.dependencies;
    for (const dep of dependenciesMap.values()) {
      if (dep.root) {
        calculateReferences(dep, dependenciesMap);
      }
    }

    for (const dep of dependenciesMap.values()) {
      if (dep.root && (includeDev || dep.depType === DepType.prod)) {
        if (strict && !dep.resolved) {
          throw new OutOfSyncError(dep.name);
        }

        if (!dependencies[dep.name]) {
          dependencies[dep.name] = buildTreeFromList(dep, dependenciesMap);

          if (!dep.resolved) {
            dependencies[dep.name].missingLockFileEntry = true;
          }
        }
      }
    }

    const groupFrequentSubTree = buildFrequentDepsSubtree(dependenciesMap);
    for (const [name, tree] of Object.entries(groupFrequentSubTree.dependencies)) {
      if (!frequentSubTree.dependencies[name]) {
        frequentSubTree.dependencies[name] = tree;
      }
    }
  }

  if (Object.keys(frequentSubTree.dependencies).length) {
    dependencies[frequentSubTree.name] = frequentSubTree;
  }

  return dependencies;
}

interface GroupDependencies {
  isDev: boolean;
  dependencies: Map<string, FlatDependency>;
}

function isDevGroup(name: string | null): boolean {
  return DEV_GROUPS.indexOf((name || '').toLowerCase()) !== -1;
}

function collectRootDeps(
  group: PaketDependencies[number],
  dependenciesMap: Map<string, FlatDependency>,
  isDev: boolean,
) {
  for (const dep of group.dependencies) {
    if (SUPPORTED_SOURCES.indexOf(dep.source.toLowerCase()) === -1) {
      continue;
    }

    const nugetDep = dep as NugetDependency;

    if (!dependenciesMap.has(nugetDep.name.toLowerCase())) {
      dependenciesMap.set(nugetDep.name.toLowerCase(), {
        name: nugetDep.name,
        // Will be overwritten in `collectResolvedDeps`.
        version: nugetDep.versionRange,
        // Will be overwritten in `collectResolvedDeps`.
        dependencies: [],
        depType: isDev ? DepType.dev : DepType.prod,
        root: true,
        refs: 1,
        // Will be overwritten in `collectResolvedDeps`.
        resolved: false,
      });
    }
  }
}

function collectResolvedDeps(
  group: PaketLock['groups'][number],
  dependenciesMap: Map<string, FlatDependency>,
  isDev: boolean,
) {
  for (const dep of group.dependencies) {
    if (SUPPORTED_SOURCES.indexOf(dep.repository.toLowerCase()) === -1) {
      continue;
    }

    if (dependenciesMap.has(dep.name.toLowerCase())) {
      const rootDep = dependenciesMap.get(dep.name.toLowerCase());

      rootDep.version = dep.version;
      rootDep.dependencies = dep.dependencies.map((d) => d.name.toLowerCase());
      rootDep.resolved = true;
    } else {
      dependenciesMap.set(dep.name.toLowerCase(), {
        name: dep.name,
        version: dep.version,
        dependencies: dep.dependencies.map((d) => d.name.toLowerCase()),
        depType: isDev ? DepType.dev : DepType.prod,
        root: false,
        refs: 0,
        resolved: true,
      });
    }
  }
}

function calculateReferences(node: FlatDependency, dependenciesMap: Map<string, FlatDependency>) {
  for (const subName of node.dependencies) {
    const sub = dependenciesMap.get(subName);

    sub.refs += node.refs;

    // Do not propagate calculations if we already reach threshold for the node.
    if (sub.refs < FREQUENCY_THRESHOLD) {
      calculateReferences(sub, dependenciesMap);
    }
  }
}

function buildFrequentDepsSubtree(dependenciesMap: Map<string, FlatDependency>): DepTree {
  const tree: DepTree = {
    name: 'meta-common-packages',
    version: 'meta',
    dependencies: {},
  };

  getFrequentDependencies(dependenciesMap).forEach((listItem: FlatDependency) => {
    const treeNode = buildTreeFromList(listItem, dependenciesMap);
    tree.dependencies[treeNode.name] = treeNode;
  });

  return tree;
}

function getFrequentDependencies(dependenciesMap: Map<string, FlatDependency>): FlatDependency[] {
  const frequentDeps = [];

  for (const dep of dependenciesMap.values()) {
    if (!dep.root && dep.refs >= FREQUENCY_THRESHOLD) {
      frequentDeps.push(dep);
    }
  }

  return frequentDeps;
}

function buildTreeFromList(listItem: FlatDependency, dependenciesMap: Map<string, FlatDependency>) {
  const tree = {
    name: listItem.name,
    version: listItem.version,
    dependencies: {},
    depType: listItem.depType,
  } as DepTree;

  for (const name of listItem.dependencies) {
    const subListItem = dependenciesMap.get(name);

    if (!(subListItem.refs >= FREQUENCY_THRESHOLD)) {
      const subtree = buildTreeFromList(subListItem, dependenciesMap);
      tree.dependencies[subtree.name] = subtree;
    }
  }

  return tree;
}
