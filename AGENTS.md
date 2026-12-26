# Working on Journalinator

Start with the [code map](docs/CODE-MAP.md). Find the task, follow its write path and run the focused tests listed there. If a change moves a responsibility, changes a permission boundary or renames a referenced test, update the affected entry in the same change.

- Check both Main and private desks when changing shared UI. They use the same canvas and different persistence paths.
- Check the [retired features register](docs/Retirement-home.md) before deleting apparently unused controls or exposing dormant features.
- Run `npm run check` and `npm test` from the repository root for code changes. Report any gaps in live multiplayer coverage separately. Use disposable worlds for Foundry checks.
