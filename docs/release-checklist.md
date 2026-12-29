# Release checklist

The release steps that are run by hand on a Mac before a release, because CI does not run them: `main` push jobs use Node 22, `pnpm test:memory` runs only in the Ubuntu and macOS jobs, and a heavy real home is only on a person's Mac.

If any step is red, stop the release and report it. Do not adjust a bound on the Mac.

## 1. Whole scans of a heavy real home on macOS

On a macOS machine with a heavy real home, check out the release commit and build its CLI, so the scans run that commit and not whatever `aiplanaudit` is on PATH. Then, from the repository root, run five fresh and five repeat whole scans, each under `/usr/bin/time -l`, with the store in a scratch folder:

```sh
CI=true pnpm install --frozen-lockfile
node scripts/build.mjs
for i in 1 2 3 4 5; do
  /usr/bin/time -l node packages/cli/bin/aiplanaudit.js scan --json --quiet --store <scratch>/fresh-$i 2> <scratch>/fresh-$i.time
  cp -R <scratch>/fresh-$i <scratch>/repeat-$i
  /usr/bin/time -l node packages/cli/bin/aiplanaudit.js scan --json --quiet --store <scratch>/repeat-$i 2> <scratch>/repeat-$i.time
done
grep "maximum resident set size" <scratch>/*.time
```

Use a new, empty `<scratch>` folder for each attempt. A `repeat-$i` left from an earlier attempt makes `cp -R` put the copy inside it, and the repeat scan becomes a second fresh scan.

Each repeat scan runs on a copy of the fresh store made just before it. `/usr/bin/time -l` prints the maximum resident set size in bytes: every peak must be under 512 MiB, which is 536,870,912 bytes.

This is by hand because the synthetic fixture in `pnpm test:memory` does not show the macOS large-buffer fault: it stayed far under 512 MiB on macOS with the code that had the fault, while the same code went over 512 MiB on a real home.

## 2. `pnpm test:memory` on that Mac under Node 24 and Node 22

On the same Mac, at the release commit, run `pnpm test:memory` five times under Node 24 and five times under Node 22, one built tree per Node (`CI=true pnpm install --frozen-lockfile` and `node scripts/build.mjs` under that Node). For each run, record the `memory probe: whole scan` line: the fresh and repeat whole-scan gap against its 50 MiB bound, and the fresh and repeat whole-scan peak against its 180 MiB bound (`WHOLE_SCAN_GAP_MIB` and `WHOLE_SCAN_PEAK_MIB` in `scripts/test-export-memory.mjs`). Every run must pass. Node 26 on macOS is not tested by hand; the public repository's install matrix installs the tool there.

This is by hand because CI runs `test:memory` on Node 22 only, and on that Mac the Node 24 gap has the least room under its bound: about 33 MiB against 50.

## 3. Cut the release: a tag publishes it

When the steps above are green, the release is cut from `main` by a tag, and `.github/workflows/publish.yml` publishes it to npm by trusted publishing. No npm token is used.

1. Bump `version` in `packages/cli/package.json` in a pull request, and merge it to `main`.
2. On the merge commit, make an annotated tag `aiplanaudit-v<version>`, where `<version>` is exactly the new version, and push it:

```sh
git tag -a aiplanaudit-v0.1.0 -m "aiplanaudit 0.1.0" <merge commit>
git push origin aiplanaudit-v0.1.0
```

The workflow fails before it installs anything if the tag's version is not the version in `packages/cli/package.json`. It then builds, runs the Ubuntu CI tests and publishes by trusted publishing (no token). A version with a hyphen, such as `0.2.0-rc.0`, goes to the `prerelease` dist-tag; any other version goes to `latest`.

The workflow passes no provenance flag. A version published from a private repository carries no provenance because npm refuses it from a private source. From a public repository, trusted publishing attaches provenance without the flag.
