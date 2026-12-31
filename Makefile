# Site deployment target for maintainers. Put your own host/path in an untracked
# `Makefile.local` (see .gitignore), e.g.:
#   HOST   = my-server
#   REMOTE = /var/www/space.example.com/index
#   SITE_URL = https://space.example.com/
-include Makefile.local

HOST     ?=
REMOTE   ?=
SITE_URL ?= https://space.lighttools.net/

.PHONY: check test deploy-site verify-site

check:
	npm run check

test:
	npm test

deploy-site:
	@test -n "$(HOST)" -a -n "$(REMOTE)" || (echo "请在 Makefile.local 中设置 HOST 与 REMOTE（或 make deploy-site HOST=... REMOTE=...）" && exit 1)
	node --check site/app.js
	ssh $(HOST) 'mkdir -p $(REMOTE).next'
	scp -q site/* $(HOST):$(REMOTE).next/
	ssh $(HOST) 'chmod 644 $(REMOTE).next/* && chmod 755 $(REMOTE).next && rm -rf $(REMOTE).prev && (mv $(REMOTE) $(REMOTE).prev || true) && mv $(REMOTE).next $(REMOTE)'
	@$(MAKE) --no-print-directory verify-site

verify-site:
	@fail=0; for p in "" features.html architecture.html; do \
		code=$$(curl -s -o /dev/null -w "%{http_code}" "$(SITE_URL)$$p"); echo "$(SITE_URL)$$p -> $$code"; \
		[ "$$code" = 200 ] || fail=1; \
	done; exit $$fail
