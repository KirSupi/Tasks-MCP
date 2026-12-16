import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

type Binding = { ref: string; id?: string };
type Installation = { projects: Record<string, Binding>; agents: Record<string, Binding> };
type Scope = { delivery: string; volume: string; workdir: string; profile?: string };
type Refs = { project_ref: string; agent_ref: string };
type Result = Refs & { project_id: string; agent_id: string };
const defaultFile = join(homedir(), '.tasks-mcp', 'bindings.json');

async function update<T>(file: string, scope: Scope, change: (installation: Installation, project: string, agent: string) => T): Promise<T> {
  const [delivery, project] = await Promise.all([realpath(scope.delivery), realpath(scope.workdir)]);
  const key = JSON.stringify([delivery, scope.volume]);
  const agent = `profile:${scope.profile || 'default'}`;
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await (await open(lock, 'wx', 0o600)).close();
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      if (Date.now() >= deadline) throw new Error(`Could not acquire lock ${lock}`);
      await setTimeout(50);
    }
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const source = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return '{}';
    });
    const bindings = JSON.parse(source) as Record<string, Installation>;
    const installation = bindings[key] ??= { projects: {}, agents: {} };
    const result = change(installation, project, agent);
    await writeFile(temporary, `${JSON.stringify(bindings, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
    return result;
  } finally {
    await unlink(lock);
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

function chooseRef(current: Binding | undefined, explicit: string | undefined, prefix: 'p' | 'a'): Binding {
  const ref = explicit ?? current?.ref ?? `${prefix}-${randomUUID()}`;
  if (!/^[a-z0-9-]{1,64}$/.test(ref)) throw new Error('ref must match [a-z0-9-]{1,64}');
  return current?.ref === ref ? current : { ref };
}

export function planBinding(scope: Scope, explicit: Partial<Refs> = {}, file = defaultFile): Promise<Refs> {
  return update(file, scope, ({ projects, agents }, project, agent) => {
    projects[project] = chooseRef(projects[project], explicit.project_ref, 'p');
    agents[agent] = chooseRef(agents[agent], explicit.agent_ref, 'a');
    return { project_ref: projects[project].ref, agent_ref: agents[agent].ref };
  });
}

export function recordBinding(scope: Scope, result: Result, file = defaultFile): Promise<void> {
  return update(file, scope, ({ projects, agents }, project, agent) => {
    if (projects[project]?.ref !== result.project_ref || agents[agent]?.ref !== result.agent_ref) {
      throw new Error('The binding changed during bootstrap; read the current refs');
    }
    projects[project].id = result.project_id;
    agents[agent].id = result.agent_id;
  });
}

async function main() {
  const [action, delivery, volume, workdir, profile, projectRef, agentRef, projectId, agentId] = process.argv.slice(2);
  if (!delivery || !volume || !workdir) throw new Error('Provide the delivery directory, volume name, and working directory');
  const scope = { delivery, volume, workdir, profile };
  if (action === 'plan') {
    console.log(JSON.stringify(await planBinding(scope, { project_ref: projectRef, agent_ref: agentRef })));
  } else if (action === 'record' && projectRef && agentRef && projectId && agentId) {
    await recordBinding(scope, { project_ref: projectRef, agent_ref: agentRef, project_id: projectId, agent_id: agentId });
  } else {
    throw new Error('Use plan or record (record requires both refs and both IDs)');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
