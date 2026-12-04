/** Shared by Auth.js and the credential vault so deployment defaults cannot grant access. */
export function getAuthSecret(): string | undefined {
  const secret =
    process.env.AUTH_SECRET?.trim() || process.env.NEXTAUTH_SECRET?.trim();
  if (
    secret &&
    (secret.length < 32 ||
      /change.this|your.auth.secret|fallback.vault|change-me/i.test(secret))
  ) {
    throw new Error(
      "Configure a random AUTH_SECRET of at least 32 characters.",
    );
  }
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error("AUTH_SECRET is required in production.");
  }
  return secret;
}
