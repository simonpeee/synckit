# Repository Guidelines

## Project Structure

AVSyncWeb has no source files, tests, or assets yet. When adding the first feature, follow the chosen framework's directory layout. If it provides no layout, use `src/` for application code, `tests/` for automated tests, and `assets/` for static files. Keep small media samples used only by tests in `tests/fixtures/`.

## Local Development and Builds

No dependency manager, development server, or build command is configured. When introducing the toolchain, document the required runtime version and exact commands in `README.md`. Cover dependency installation, local startup, testing, and production builds. Verify the instructions from a clean checkout before submitting the change.

## Coding Style and Naming

Until the project adopts a formatter, use spaces for indentation and keep indentation consistent within each file. Choose descriptive names that include units for timing values, such as `offsetMs` or `durationSeconds`. When adding a formatter or linter, commit its configuration and document how to run it.

## Testing

No test framework or coverage threshold is configured. Add tests alongside new behavior. Name each test for the condition and expected result, such as `zero offset preserves playback position`. For bug fixes, reproduce the failure in a test and confirm it passes after the fix.

## Commits and Pull Requests

No Git history is available to establish a commit convention. Use short, imperative summaries such as `Add playback offset controls`. Keep each commit focused on one change.

In pull requests, describe the user-visible effect, link any relevant issue, and list the checks you ran. Include screenshots for visual changes or reproduction steps for playback issues.
