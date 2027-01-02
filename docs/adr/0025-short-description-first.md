# ADR 0025: The short description comes first and is complete

- Status: Accepted when the CEO merges this change (order 2027-01-02)
- Date: 2027-01-02
- Decides for: `SERVER_SHORT_DESCRIPTION` and `SERVER_DESCRIPTION` in
  `lib/server-metadata.ts`, and their copies in `package.json`, `glama.json`,
  `smithery.yaml`, `.plugin/plugin.json` and the live manifest.
- Changes: the order in the category law (CEO lock 2026-09-28), and the rule
  that `package.json` carries the long description.

## Context

`package.json` carried 834 characters. The npm registry stored the first 255 and
stopped in the middle of a sentence (measured 2027-01-02 on
`registry.npmjs.org/hemmabo-mcp-server`, 7.1.9). What a reader saw did not say
that MCP access is free or that the host software is a separate subscription.

npm 7.1.9 and the live manifest 7.1.9 also described search differently: #582
changed the manifest text after the release, without a new version.

## Decision

1. One short description, at most 255 characters and complete in itself:

   > Vacation rental software. A signed stay offer on the host's own domain. Free MCP tools find stays by place, dates and guests, without an account or API key. The guest books and pays on the host's own website. Host software is a separate subscription.

2. `package.json` carries exactly the short description.
3. The long description opens with the short one, then the use-when, the agent
   role and the facts. The category law is still the first sentence, word for word.
4. The instructions keep the law, the use-when and the agent role first. A
   paragraph on access and scope follows them.
5. The count sentence and the ownership sentences stay on every long surface.
   They are no longer required in `package.json`, where they never reached a reader.
6. Text that ships in the npm package changes only together with a version.
   `scripts/release-chain-measure.mjs` compares content, not only version numbers:
   `/mcp` and `/mcp/chatgpt` separately, the manifests, the server card, the npm
   package and the MCP Registry. What it cannot compare it reports as not
   verified, and the run stays red.
7. The line on what to do after search (`SEARCH_AFTER`, lock 2026-09-28) no longer
   calls the link from search the host's direct booking URL. The guest's booking
   link is only the signed one from the verified offer for the same stay. The ban
   on ranking, price comparison and favourites stays word for word.

## Not changed

Product name, endpoints, authentication, tools, booking behaviour, the
`/mcp/chatgpt` and `/mcp/muse` texts, and the 100-character `server.json` text.
