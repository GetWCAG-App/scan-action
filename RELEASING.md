# Releasing

1. Run the tests: `npm test`.
2. Bump `version` in `package.json`, commit and push.
3. Tag the release and move the major tag, so `@v1` users get it:

   ```
   git tag v1.x.y
   git tag -f v1
   git push origin v1.x.y
   git push -f origin v1
   ```

4. Publish a GitHub release for `v1.x.y` (tick "Publish this Action to the GitHub Marketplace").

Issue matching happens in getWCAG's backend (fingerprints v2), not in this action.
Keep `src/redact.js` in step with `services/ci/redact.ts` in the backend.
