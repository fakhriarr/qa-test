export const BUG_HUNT_PROOF_MAX_BYTES = 2_097_152;
export const BUG_HUNT_PROOF_MAX_PER_RUN = 500;
export const BUG_HUNT_PROOF_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export type BugHuntProofMimeType = (typeof BUG_HUNT_PROOF_MIME_TYPES)[number];

export type BugHuntProofUpload = {
  proof: { bugId: string; publicUrl: string; sha256: string; sizeBytes: number };
  replay: boolean;
};

export type BugHuntProof = {
  publicId: string;
  bugId: string;
  publicUrl: string | null;
  mimeType: BugHuntProofMimeType;
  sizeBytes: number;
  createdAt: string;
  readyAt: string | null;
  state: "pending" | "ready" | "deleting";
};
export type BugHuntProofList = { proofs: BugHuntProof[] };
export type BugHuntProofDelete = { deleted: boolean };
export type BugHuntProofDeleteFailureCode =
  "PROOF_DELETE_FAILED" | "PROOF_DELETE_UNCONFIRMED" | "PROOF_DELETE_NOT_ATTEMPTED";
export type BugHuntProofDeleteResult = {
  deletedCount: number;
  failed: { publicId: string; bugId: string; code: BugHuntProofDeleteFailureCode }[];
};
export type BugHuntProofErrorCode =
  | "UNAUTHORIZED_CALLBACK" | "MACHINE_REQUEST_REQUIRED" | "HOST_NOT_ALLOWED" | "ORIGIN_NOT_ALLOWED"
  | "INVALID_REQUEST" | "AUTH_REQUIRED" | "MEMBERSHIP_REQUIRED" | "NOT_FOUND"
  | "PROOF_NOT_READY" | "PROOF_CONFLICT" | "PROOF_LIMIT_REACHED" | "PROOF_DELETING"
  | "BODY_TOO_LARGE" | "INVALID_PROOF_ID" | "INVALID_MULTIPART" | "INVALID_PROOF_IMAGE"
  | "HASH_MISMATCH" | "PROOF_STORAGE_UNAVAILABLE" | BugHuntProofDeleteFailureCode;
