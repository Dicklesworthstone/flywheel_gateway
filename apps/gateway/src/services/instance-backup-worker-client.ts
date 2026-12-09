import { fileURLToPath } from "node:url";
import { sqlite } from "../db";
import {
  createInstanceBackup,
  InstanceBackupError,
  type InstanceBackupManifest,
  stageInstanceBackup,
  verifyStagedRecovery,
  type StagedDatabaseRecovery,
} from "./instance-backup.service";

type CreateRequest = {
  operation: "create";
  input: Parameters<typeof createInstanceBackup>[0];
};
type StageRequest = { operation: "stage"; backupId: string };
type VerifyRequest = { operation: "verify"; stageId: string };
type BackupRequest = CreateRequest | StageRequest | VerifyRequest;
type Completed =
  | { operation: "create"; result: InstanceBackupManifest }
  | { operation: "stage" | "verify"; result: StagedDatabaseRecovery };
type WorkerFailure = {
  operation: "error";
  code: InstanceBackupError["code"];
  status: InstanceBackupError["status"];
  message: string;
};

export function instanceBackupWorkerPath(): string {
  const entry = import.meta.url.endsWith(".ts")
    ? "../instance-backup-worker.ts"
    : "./instance-backup-worker.js";
  return fileURLToPath(new URL(entry, import.meta.url));
}

export function executeManualBackup(request: BackupRequest): Completed {
  switch (request.operation) {
    case "create":
      return {
        operation: "create",
        result: createInstanceBackup(request.input),
      };
    case "stage":
      return {
        operation: "stage",
        result: stageInstanceBackup(request.backupId),
      };
    case "verify":
      return {
        operation: "verify",
        result: verifyStagedRecovery(request.stageId),
      };
  }
}

export function backupWorkerFailure(error: unknown): WorkerFailure {
  if (error instanceof InstanceBackupError) {
    return {
      operation: "error",
      code: error.code,
      status: error.status,
      message: error.message,
    };
  }
  return {
    operation: "error",
    code: "BACKUP_OPERATION_FAILED",
    status: 500,
    message: "Instance backup operation failed",
  };
}

async function dispatch(request: BackupRequest): Promise<Completed> {
  const main = sqlite
    .query<{ file: string }, []>(
      "SELECT file FROM pragma_database_list WHERE name = 'main'",
    )
    .get();
  // An in-memory connection is private to this process.
  if (!main?.file) return executeManualBackup(request);
  const child = Bun.spawn(
    [process.execPath, instanceBackupWorkerPath(), "manual"],
    {
      env: {
        ...process.env,
        DB_FILE_NAME: main.file,
        DB_AUTO_MIGRATE: "false",
        LOG_LEVEL: "silent",
      },
      stdin: new Blob([JSON.stringify(request)]),
      stdout: "pipe",
      stderr: "inherit",
    },
  );
  const [status, output] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
  ]);
  if (status !== 0)
    throw new InstanceBackupError(
      "BACKUP_OPERATION_FAILED",
      "Instance backup worker exited before returning its result",
      500,
    );
  const reply = JSON.parse(output) as Completed | WorkerFailure;
  if (reply.operation === "error")
    throw new InstanceBackupError(reply.code, reply.message, reply.status);
  if (reply.operation !== request.operation || !reply.result)
    throw new InstanceBackupError(
      "BACKUP_OPERATION_FAILED",
      "Unexpected instance backup worker response",
      500,
    );
  return reply;
}

let pending: Promise<void> = Promise.resolve();

export function runManualBackup(
  request: CreateRequest,
): Promise<InstanceBackupManifest>;
export function runManualBackup(
  request: StageRequest | VerifyRequest,
): Promise<StagedDatabaseRecovery>;
export async function runManualBackup(
  request: BackupRequest,
): Promise<InstanceBackupManifest | StagedDatabaseRecovery> {
  // Preserve one manual disk-intensive operation at a time on this gateway.
  const work = pending.then(() => dispatch(request));
  pending = work.then(
    () => {},
    () => {},
  );
  return (await work).result;
}
