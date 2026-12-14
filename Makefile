.PHONY: all test build validate-kanban check

all: check

test:
	npm test

build:
	npm run build

validate-kanban:
	@if [ -f kanban/validate_board.py ]; then \
		python3 kanban/validate_board.py; \
	else \
		echo "Kanban manifest not present on this branch; skipping."; \
	fi

check: test validate-kanban build
