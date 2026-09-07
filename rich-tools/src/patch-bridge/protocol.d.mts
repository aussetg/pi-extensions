export const VERSION: number;
export const MAX_PATCH_BYTES: number;
export const MAX_FRAME_BYTES: number;
export const MAX_RESPONSE_BYTES: number;
export const MAX_TEXT_BYTES: number;
export const SOCKET_ENV: string;
export const CAPABILITY_ENV: string;
export const BIN_ENV: string;
export interface PatchBridgeRequest {
  version: number;
  capability: string;
  requestId: string;
  patch: string;
}
export function parseRequest(value: unknown): PatchBridgeRequest;
export function boundedText(text: unknown, maximum?: number): string;
