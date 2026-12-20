# Example: commit a CLAUDE.md like this at each repo's root

Claude Code auto-loads a repo's own `CLAUDE.md`. Use it to describe structure the model can't infer
at a glance — especially for multi-project .NET solutions and Python package/API monorepos.

---

# <Repo name>

## Layout
- `Src/Company.Api/` — the ASP.NET Core API (entry point).
- `Src/Company.Domain/` — domain models; referenced by Api and Infrastructure.
- `Src/Company.Infrastructure/` — RavenDB access; references Domain.
- Solution: `Company.sln` — build/test via the solution so project references resolve.

## Build / test
- Build: `dotnet build Company.sln`
- Test: `dotnet test Company.sln` (this is what `.botci.json` runs in CI).

## Conventions
- Migrations live in `Src/Company.Migrations/` — one file per change, runnable on any environment.
- Don't edit generated files under `*/obj/` or `*/bin/`.
