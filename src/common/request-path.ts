/** Invitation tokens are credentials, including on failed or unmatched requests. */
export function safeRequestPath(path: string): string {
  return path.replace(/^(\/admin\/staff\/invitations\/)[^/]+/i, '$1[redacted]');
}
