include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-env --allow-run=git,sh,sha256sum,shasum extensions/models/
