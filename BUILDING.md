# Local and hosted startup

Run `npm run dev`, `npm run build`, and the runtime command in package.json. When `.env.local` exists, the Node launcher requires `oprun` and resolves it before the raw npm command. A clean hosted checkout without that file uses platform-injected environment variables directly and requires no 1Password binary.

Direct framework config entrypoints reject unresolved public `op://` values, including surrounding whitespace and a matching quote pair. Errors report variable names only. Resolved values are not modified; public/private classification and plaintext DSNs are unchanged.

Use `npm run test:local-env` for the synthetic launcher/config tests. Raw aliases preserve command flags and compound stages. Additional arguments are forwarded through npm. Interrupts stop the child process group.

Vercel continues to use its existing `npx vite build` override and `npm install --production=false` install command. The config guard covers that direct build. Data-generation aliases remain unchanged.
