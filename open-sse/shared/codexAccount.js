export function decodeOpenAIAuthClaims(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return payload?.["https://api.openai.com/auth"] || null;
  } catch {
    return null;
  }
}

export function resolveCodexAccountId(providerSpecificData) {
  return providerSpecificData?.workspaceId || providerSpecificData?.chatgptAccountId || providerSpecificData?.accountId || null;
}

export function resolveCodexImageAccountId(credentials) {
  return credentials?.providerSpecificData?.chatgptAccountId
    || decodeOpenAIAuthClaims(credentials?.idToken)?.chatgpt_account_id
    || null;
}
