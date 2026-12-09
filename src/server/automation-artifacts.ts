import "./only";
import { createHash } from "node:crypto";
import { assert, Fault } from "./errors";
import { checkBoundedArchive, checkXlsxArchive } from "./testing-xlsx";

export const AUTOMATION_ARTIFACT_LIMIT = 5 * 1024 * 1024;
export type AutomationArtifactKind = "updated_workbook" | "playwright_bundle";

export function validateAutomationArtifact(kind: AutomationArtifactKind, fileName: string, bytes: Buffer, sha256: string) {
  assert(/^[A-Za-z0-9][A-Za-z0-9_. -]{0,119}$/.test(fileName), 400, "INVALID_FILE", "Nama artefak tidak valid.");
  assert(bytes.length > 0, 400, "INVALID_FILE", "Artefak kosong.");
  assert(bytes.length <= AUTOMATION_ARTIFACT_LIMIT, 413, "BODY_TOO_LARGE", "Artefak melebihi 5 MiB.");
  assert(/^[0-9a-f]{64}$/.test(sha256) && sha256 === createHash("sha256").update(bytes).digest("hex"),
    400, "CHECKSUM_MISMATCH", "Checksum artefak tidak cocok.");
  const name = fileName.toLowerCase();
  try {
    if (kind === "updated_workbook" && name.endsWith(".xlsx")) {
      checkXlsxArchive(bytes, undefined, { maxArchiveBytes: AUTOMATION_ARTIFACT_LIMIT });
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    }
    if (kind === "playwright_bundle" && name.endsWith(".zip")) {
      checkBoundedArchive(bytes, AUTOMATION_ARTIFACT_LIMIT, () => {});
      return "application/zip";
    }
    if (kind === "playwright_bundle" && name.endsWith(".spec.ts")) {
      const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (source.trim() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(source)) return "text/plain; charset=utf-8";
    }
  } catch { /* Invalid file content is reported uniformly without exposing its contents. */ }
  throw new Fault(415, "INVALID_ARTIFACT_FORMAT", "Format artefak tidak sesuai.");
}
