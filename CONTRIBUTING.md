# Contributing to ThoughtDAG

[中文](./CONTRIBUTING_ZH.md)

Thank you for helping improve ThoughtDAG. Contributions are welcome when they make context more visible, editable, reliable, or useful without taking control away from the user.

## Before you start

For a small bug fix, documentation correction, translation, or focused test, feel free to open a pull request directly.

Please open an issue before implementing a significant change, especially one that affects:

- how graph paths become model context;
- node, edge, backup, or migration formats;
- privacy, security, model connections, or network behavior;
- major interaction patterns or canvas semantics;
- licensing, collaboration, accounts, or paid-service boundaries.

Early discussion avoids duplicate work and confirms that the proposed behavior fits the product direction. An issue discussion is not a promise that a pull request will be merged.

## Development setup

```bash
npm install
npm run dev:vite-server   # proxy on :3001 and the app on :5173, one command
```

`npm run server` and `npm run dev` still work in two terminals. Both routes
read `PORT` and `VITE_API_BASE` from `.env`, with the shell's environment
winning over the file.

Before submitting, run the checks relevant to your change:

```bash
npm run lint
npm run build
npm run smoke
npm run test:all   # every test:* script in package.json
```

Two of the tests load the built plugin, so in a fresh clone run `npm run dsh:build` once before `npm run test:all`.

If a check cannot be run or has an unrelated pre-existing failure, explain that clearly in the pull request.

## Pull request guidelines

- Keep each pull request focused on one problem.
- Explain the user-visible behavior and why the change is needed.
- Include screenshots or a short recording for interaction or visual changes.
- Add or update tests when behavior changes. Register a new test script in `package.json` as `test:<name>` with a `node …` command, so `npm run test:all` runs it.
- Preserve existing data and backup compatibility, or document the migration.
- Update both English and Chinese UI copy when applicable.
- Do not add promotional third-party brand names to generic UI copy.
- Do not include API keys, personal research material, private conversations, or generated build artifacts.

Maintainers may ask for a change to be split, revised, or discussed further before review.

## Licensing and contributor declaration

ThoughtDAG uses an **inbound = outbound** contribution policy: contributions accepted into this public repository are licensed under the same [MIT License](./LICENSE) as the repository.

By submitting a pull request, you certify that:

1. you wrote the contribution or otherwise have the right to submit it;
2. your employer or another rights holder does not prevent the submission, or you have obtained the required permission;
3. you agree that the contribution may be used, modified, distributed, sublicensed, and sold under the MIT License;
4. you have disclosed third-party code, assets, data, or other licensing restrictions associated with the contribution.

ThoughtDAG may offer official binaries, hosted services, support, or separately developed proprietary modules. Contributions accepted into this repository remain available to everyone under the MIT License.

## AI-assisted contributions

AI assistance does not transfer responsibility away from the contributor. If a substantial part of a contribution was generated or transformed by an AI system:

- disclose that use in the pull request;
- review and understand every submitted change;
- verify that it does not reproduce incompatible third-party material;
- do not submit private, confidential, or employer-owned material without permission;
- remain responsible for correctness, security, tests, and licensing.

Minor completion, formatting, or language assistance does not need a detailed tool log. The disclosure should be proportional to the contribution and useful to reviewers.

## Keeping maintenance small

A merged change is maintained long after it lands, so a pull request is weighed by what it costs to keep as well as by whether it works:

- **One implementation per job.** Reuse the proxy (`server.mjs`), the agent runtime clients and the existing parsers rather than writing a second copy. A new host runs the same proxy, the way the desktop app does.
- **Vendor-specific options only where the generic route falls short.** Most providers fit the OpenAI-compatible connection or a custom endpoint. A preset for one vendor carries only what that vendor needs, since it has to follow that vendor's changes.
- **Host differences in one place.** What a host (desktop, Harness, a plugin) can or cannot do is decided in one module (`src/lib/embedded.ts` today), and components read it from there instead of checking the host themselves.
- **Per-runtime work has to pay for itself.** A feature that needs its own handling in every agent runtime should bring a clear gain. Otherwise start with the smallest version that helps.

## Review principles

ThoughtDAG is a human-in-the-loop context workbench. Contributions should preserve these product principles:

- wires and explicit references must truthfully reflect model context;
- the user, not an autonomous process, controls branching, merging, and pruning;
- local-first behavior and clear privacy boundaries are defaults;
- visual structure must remain usable across semantic zoom levels;
- layouts must respect context-flow direction and keep conversation chains coherent.

Thank you for contributing thoughtfully.
