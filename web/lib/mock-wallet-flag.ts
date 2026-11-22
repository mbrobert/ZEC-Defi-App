/**
 * Whether the test-only mock wallet may exist. On only for the flag exactly "1" and a non-production build.
 * "true", "1 ", an unset flag, or production with "1" all leave it off.
 */
export function mockWalletEnabled({ flag, nodeEnv }: { flag: string | undefined; nodeEnv: string | undefined }): boolean {
  return flag === "1" && nodeEnv !== "production";
}
