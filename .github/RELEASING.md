# Publishing Favigen

## One-time setup

1. In GitHub, create the `npm` environment. Restrict deployments to release tags matching `v*`, require approval, and protect tag creation and updates with a repository ruleset. Limit release tags to trusted maintainers.
2. Open the [npm package settings](https://www.npmjs.com/package/@jo-hemphill/favigen/access) and add a [GitHub Actions trusted publisher](https://docs.npmjs.com/trusted-publishers/). Use owner `josh-hemphill`, repository `favigen`, workflow filename `publish.yml`, and environment `npm`.
3. Allow direct `npm publish`. Separate `npm dist-tag` access is unnecessary. The workflow uses short-lived OpenID Connect credentials and needs no stored npm token.

## Stable releases

Merge the version bump and changelog into `latest`. Verify that its tip is the intended release commit. Create a new annotated tag matching the package version, for example with the following commands from a clean checkout.

```sh
git fetch origin latest
version=$(git show origin/latest:package.json | jq -r .version)
git tag -a "v$version" origin/latest -m "Release $version"
git push origin "refs/tags/v$version"
```

Pushing the tag starts the release. The workflow checks the tag and commit, then runs the full Test matrix. Review the tagged workflow and test results before approving the `npm` deployment. The publish job verifies the Linux Node 24 tarball from the same run, checks registry metadata, runs a dry run, and publishes those bytes with provenance.

If publication fails or registry verification times out, check the package version, integrity, provenance and `latest` on npm before retrying. Rerun a failed job only if the version is still absent and the original artifact is available. Never move a release tag or reuse a published version.
