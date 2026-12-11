/**
 * Offline tests never inherit the developer's Claude or Anthropic settings.
 * A shell that exports a base URL, token, key, login directory or cloud
 * provider switch would otherwise change what the drivers start with and make
 * results depend on the machine. Tests that need one of these set it
 * themselves.
 */
const ambient = /^(ANTHROPIC_|CLAUDE_)/;

for (const name of Object.keys(process.env))
  if (ambient.test(name)) delete process.env[name];
