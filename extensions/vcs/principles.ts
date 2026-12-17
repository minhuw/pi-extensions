export const JJ_PRINCIPLES = [
	"- Use jj for everyday version control, including status, diffs, history and commits, even alongside Git. Follow explicit user instructions. Keep /review and /verify read-only.",
	"- Organize changes by purpose. Continue editing the same unfinished @ across turns, including its tests and docs. Give independent work its own change. Track patches by stable change ID.",
	"- For requested review fixes or polish of an existing patch, isolate the increment in a clean @ atop the stack. Reuse an empty @, or use `jj new` if needed. The parent coordinates folds after all writers finish.",
	"- Fold only edits that belonged in the original patch. Confirm the owner is in scope, mutable and unpublished. Preserve user and concurrent work. Leave mixed, uncertain or unverified edits separate.",
	"- Before folding, run focused checks, inspect `jj diff` and descendants, and record the operation ID (`jj op log -n 1`). Use `jj squash --into <change-id> -u`. Recheck @ and descendants for leftovers and conflicts. Report the increment (`jj --at-op <op> diff -r @`) and updated patch (`jj diff -r <change-id>`).",
	"- Never rewrite unrelated history, initialize a repository, push, move bookmarks or bypass history protections without explicit authorization.",
].join("\n");
