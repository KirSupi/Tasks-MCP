import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const composeFile = join(root, 'compose.yaml');

export type BootstrapProfile = {
  project_id: string;
  agent_id: string;
  mcp_url: string;
  auth_enabled: boolean;
  headers: Record<string, string>;
  credential_status?: string;
};

type Resource = { name: string; external?: boolean; driver?: string; driver_opts?: object };
type Model = {
  services: Record<string, {
    container_name?: string;
    image: string;
    ports: { target: number; published: string | number; host_ip: string }[];
    volumes: { type: string; source: string; target: string }[];
  }>;
  networks: Record<string, Resource>;
  volumes: Record<string, Resource>;
};

function testEnv(port: number) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(TRACKER_|COMPOSE_)/i.test(key)));
  return { ...env, GOMAXPROCS: env.GOMAXPROCS ?? '2', TRACKER_PORT: String(port) };
}

export async function testPort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      assert(address && typeof address !== 'string');
      server.close(error => error ? reject(error) : resolve(address.port));
    });
  });
}

export class ComposeProject {
  readonly origin: string;
  readonly override: string;
  readonly envFile: string;
  private validated = false;

  constructor(readonly name: string, readonly port: number, readonly image: string, directory: string) {
    this.origin = `http://127.0.0.1:${port}`;
    this.override = join(directory, `${name}.json`);
    this.envFile = join(directory, `${name}.env`);
    writeFileSync(this.override, JSON.stringify({ services: { tracker: { image } } }));
    writeFileSync(this.envFile, '');
  }

  private docker(args: string[], options: { input?: Buffer; adminKey?: string } = {}) {
    const env = testEnv(this.port);
    if (options.adminKey) Object.assign(env, { TRACKER_ADMIN_KEY: options.adminKey });
    const result = spawnSync('docker', args, {
      cwd: root, env, input: options.input, maxBuffer: 32 * 1024 * 1024, timeout: 300_000,
    });
    if (result.error) throw result.error;
    return result;
  }

  private run(args: string[], options?: { input?: Buffer; adminKey?: string }) {
    return this.docker(['compose', '--project-name', this.name, '--env-file', this.envFile,
      '-f', composeFile, '-f', this.override, ...args], options);
  }

  compose(args: string[], input?: Buffer) {
    const result = this.run(args, { input });
    if (result.status !== 0) {
      const buildOutput = args.includes('--build') ? `\n${result.stdout}` : '';
      throw new Error(`${this.name}: docker compose ${args[0]} exited with code ${result.status}\n${result.stderr}${buildOutput}`);
    }
    return result.stdout;
  }

  validateIsolation() {
    const model = JSON.parse(this.compose(['config', '--format', 'json']).toString()) as Model;
    assert.deepEqual(Object.keys(model.services), ['tracker']);
    const service = model.services.tracker;
    assert(!service.container_name, 'The test requires a container without a fixed name');
    assert.equal(service.image, this.image);
    assert.equal(service.ports.length, 1);
    const [port] = service.ports;
    assert.equal(port.host_ip, '127.0.0.1');
    assert.equal(port.target, 8765);
    assert.equal(Number(port.published), this.port);
    for (const resources of [model.volumes, model.networks]) {
      for (const [key, resource] of Object.entries(resources)) {
        assert(!resource.external && !resource.driver_opts, 'The test requires local resources without external paths');
        assert.equal(resource.name, `${this.name}_${key}`);
      }
    }
    assert.equal(service.volumes.length, 1);
    const [volume] = service.volumes;
    assert.equal(volume.type, 'volume');
    assert.equal(volume.target, '/data');
    assert(Object.hasOwn(model.volumes, volume.source));
    this.validated = true;
    return model.volumes[volume.source].name;
  }

  async start(...options: string[]) {
    assert(this.validated);
    this.compose(['up', '-d', '--wait', ...options]);
    const deadline = Date.now() + 5000;
    let failure: unknown;
    do {
      try {
        const response = await fetch(`${this.origin}/health/ready`, {
          headers: { Connection: 'close' }, signal: AbortSignal.timeout(1000),
        });
        await response.arrayBuffer();
        if (response.status === 200) return;
        failure = new Error(`GET /health/ready: HTTP ${response.status}`);
      } catch (error) {
        failure = error;
      }
      await setTimeout(100);
    } while (Date.now() < deadline);
    throw new Error('Could not confirm database readiness from the host after Compose up --wait', { cause: failure });
  }

  close() {
    if (this.validated) this.compose(['down', '--volumes']);
  }

  removeImage() {
    if (!this.validated) return;
    const exists = this.docker(['image', 'inspect', this.image]);
    if (exists.status === 0) {
      const result = this.docker(['image', 'rm', this.image]);
      assert.equal(result.status, 0, result.stderr.toString());
    }
  }

  tryBootstrap(refs: { project_ref: string; agent_ref: string }, name: string, key?: string, rotate = false) {
    const args = ['exec', '-T', ...(key ? ['-e', 'TRACKER_ADMIN_KEY'] : []),
      'tracker', 'trackerctl', 'bootstrap', '--project-ref', refs.project_ref, '--project-name', name,
      '--agent-ref', refs.agent_ref, '--agent-name', 'SDK agent', '--json'];
    if (rotate) args.push('--rotate-agent-key');
    return this.run(args, { adminKey: key });
  }

  bootstrap(...args: Parameters<ComposeProject['tryBootstrap']>): BootstrapProfile {
    const result = this.tryBootstrap(...args);
    assert.equal(result.status, 0, 'trackerctl bootstrap must succeed');
    const profile = secretJson<BootstrapProfile>(result.stdout);
    assert.equal(profile.mcp_url, `${this.origin}/mcp`);
    return profile;
  }

  recoverAdmin() {
    const result = this.run(['exec', '-T', 'tracker', 'trackerctl', 'recover-admin', '--json']);
    assert.equal(result.status, 0, 'trackerctl recover-admin must succeed');
    return secretJson<{ id: string; secret: string }>(result.stdout);
  }

  async backup(path: string) {
    const imageId = this.docker(['image', 'inspect', '--format', '{{.Id}}', this.image]);
    assert.equal(imageId.status, 0);
    this.compose(['stop', 'tracker']);
    try {
      const archive = this.volumeCommand('tar -C /data -cf - .');
      assert(archive.length > 0);
      writeFileSync(path, archive, { mode: 0o600, flag: 'wx' });
      return { checksum: checksum(archive), imageId: imageId.stdout.toString().trim() };
    } finally {
      await this.start('--no-build');
    }
  }

  restore(path: string, backup: { checksum: string; imageId: string }) {
    const archive = readFileSync(path);
    assert.equal(checksum(archive), backup.checksum, 'Backup archive SHA-256 checksum does not match');
    const imageId = this.docker(['image', 'inspect', '--format', '{{.Id}}', this.image]);
    assert.equal(imageId.status, 0);
    assert.equal(imageId.stdout.toString().trim(), backup.imageId);
    this.volumeCommand('set -eu; test -z "$(ls -A /data)"; tar -C /data -xpf -', archive);
  }

  private volumeCommand(command: string, input?: Buffer) {
    assert(this.validated);
    return this.compose(['run', '--rm', '--no-deps', '-T', '--entrypoint', 'sh',
      'tracker', '-c', command], input);
  }
}

function checksum(archive: Buffer) {
  return createHash('sha256').update(archive).digest('hex');
}

function secretJson<T>(stdout: Buffer): T {
  try {
    return JSON.parse(stdout.toString()) as T;
  } catch {
    throw new Error('trackerctl did not return a single JSON object');
  }
}

export async function web<T>(project: ComposeProject, operation: string, args: object = {}, cookie?: string): Promise<T> {
  const headers: Record<string, string> = { Origin: project.origin, 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const response = await fetch(`${project.origin}/api/v1/operations/${operation}`, {
    method: 'POST', headers, body: JSON.stringify(args), signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, 200, `Web operation ${operation}: HTTP ${response.status}`);
  const payload = await response.json() as { data: T };
  assert(Object.hasOwn(payload, 'data'), `Web operation ${operation} did not return data`);
  return payload.data;
}

export async function login(project: ComposeProject, key: string, status = 200) {
  const response = await fetch(`${project.origin}/api/v1/session`, {
    method: 'POST', headers: { Origin: project.origin, Authorization: `Bearer ${key}` },
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, status, 'Exchange the administrator key for a session');
  if (status !== 200) return '';
  const cookie = response.headers.get('set-cookie');
  assert(cookie, 'The session must return a cookie');
  assert(/;\s*HttpOnly\b/i.test(cookie), 'The session cookie must be HttpOnly');
  return cookie.split(';', 1)[0];
}
