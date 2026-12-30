# Commit mode reads a commit with git through Deno.Command, which swamp flags.
ACCEPTED_WARNINGS = deno-command

include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-env --allow-run=git,sh,sha256sum,shasum extensions/models/
