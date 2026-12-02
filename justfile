
settings := "settings/custom.json"

[private]
default:
    @just --list

[private]
build:
    make build SETTINGS_FILE={{settings}}

[private]
dev:
    make dev SETTINGS_FILE={{settings}}

[private]
check:
    make lint

[private]
format:
    make format

[private]
test-commit:
    node tools/check-dependency-policy.js
    make checkformatting
    make lint

[private]
test-push: test-commit
    yarn test

[private]
test-ci: test-push
    make checkbuild
    make build SETTINGS_FILE={{settings}}

[private]
_test-review-button:
    yarn test --grep review-button-test
