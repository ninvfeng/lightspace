HOST   ?= gz3
REMOTE ?= /data/1panel/www/sites/space.lighttools.net/index

.PHONY: check test deploy-site verify-site

check:
	npm run check

test:
	npm test

deploy-site:
	node --check site/app.js
	ssh $(HOST) 'mkdir -p $(REMOTE).next'
	scp -q site/* $(HOST):$(REMOTE).next/
	ssh $(HOST) 'chmod 644 $(REMOTE).next/* && chmod 755 $(REMOTE).next && rm -rf $(REMOTE).prev && (mv $(REMOTE) $(REMOTE).prev || true) && mv $(REMOTE).next $(REMOTE)'
	@$(MAKE) --no-print-directory verify-site

verify-site:
	@curl -s -o /dev/null -w "https://space.lighttools.net/ -> %{http_code} (%{time_total}s)\n" https://space.lighttools.net/
