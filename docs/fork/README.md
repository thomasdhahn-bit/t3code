# Fork: project coordination

This fork adds a project coordinator on top of T3 Code. Decisions are in [decisions.md](./decisions.md).

## CI

[`fork-ci.yml`](../../.github/workflows/fork-ci.yml) runs on GitHub-hosted runners. GitHub leaves
Actions off on forks until the owner enables them in the Actions tab. After enabling, disable the
upstream workflows there: most need Blacksmith runners or upstream secrets and would stay queued or
fail. Keeping their files unchanged avoids merge conflicts.

## Upstream merge (weekly)

```bash
git remote add upstream https://github.com/pingdotgg/t3code   # once
git fetch upstream main
git switch -c sync/upstream-$(date +%F) origin/main
git merge upstream/main
```

Open a pull request and merge it with a merge commit. A squash or rebase merge loses the upstream
ancestry, and every later sync conflicts again. A new upstream workflow arrives enabled, so check
the Actions tab after each sync.
