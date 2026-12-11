# Tasks: model listing

- [x] `listClaudeModels({ auth, driver, executable, environment, inheritEnvironment, cwd, settingSources, spawnProcess, signal, timeoutMs })`, exported from `./omp`: `initialize` only, on `claude -p` stream-json and through the Agent SDK's `supportedModels()`; same credential and environment rules as sessions.
- [x] Timeout and abort stop Claude Code; a refused or missing answer fails with a readable error.
- [x] Tests against a no-inference Claude Code double on both transports; offline proof with Claude Code 2.1.332, `sdk` and `cli`, API key and login, no network.
