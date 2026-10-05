export function parseDiceCommand(text: string): string | null {
  const input = text.trim();
  const command = /^\/(?:r|roll|주사위)\s+(.+)$/i.exec(input);
  if (command) return command[1].trim();
  return /^(?:\d{1,2})?d\d+(?:\s*[+-]\s*\d+)?$/i.test(input) ? input.replace(/\s/g, '') : null;
}

export function inviteCode(input: string): string {
  const value = input.trim();
  try { return new URL(value).searchParams.get('invite') || value; } catch { return value; }
}
