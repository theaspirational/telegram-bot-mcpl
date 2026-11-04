These three production source files are copied from agent-framework commit
6c5c31af, src/{author-presentation,supplied-text,notice-tags}.ts, for portable
integration tests against the actual presentAuthor implementation. Only the
leading @ts-nocheck directive is added: the external membrane import is type-only.
No production Telegram code imports these test fixtures.

LICENSE contains the exact upstream MIT copyright and permission notice from
that same commit and applies to these copied source files.
