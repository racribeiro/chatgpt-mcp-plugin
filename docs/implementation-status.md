# Estado da implementação

## Funcionalidades

- Registo de destinos MCP, OpenAPI ou híbridos, exigindo pelo menos um endpoint.
- Catálogos por origem com schemas, anotações, estado de atualização e revisão.
- Catálogos MCP grandes paginados e guardados por ferramenta com pesquisa e recuperação seletiva de schemas; a atualização só ativa uma revisão depois da descoberta completa.
- Descoberta e atualização individual ou em lote; falhas preservam o catálogo anterior como desatualizado.
- Execução de operações de leitura OpenAPI/MCP, com allowlist local para ferramentas MCP.
- OAuth no browser com PKCE, descoberta de metadados, callback protegido por estado, armazenamento cifrado e renovação de tokens.
- Ferramentas de escrita do Screen Manager com confirmação, incluindo `write_project_file` com validação de caminho e SHA-256 obrigatório para substituições.
- `send_input` compatível com listas de strings e `delay_ms` predefinido de 200 ms, mantendo adaptador para o schema anterior anunciado pelo Screen Manager.
- Guia de reverse proxy HTTPS do Home Assistant em `docs/home-assistant-mcp.md`.

## Verificação

Os testes cobrem registo MCP/OpenAPI/híbrido, catálogos paginados com mais de 200 ferramentas, recuperação de schemas completos, cursores repetidos, falhas de atualização com preservação do catálogo e allowlist, descoberta Home Assistant simulada e as restantes regressões. O build inclui o SDK MCP e valida o artefacto do Site. Os limites de catálogo e infraestrutura estão em `docs/remote-tool-limit-large-catalogs.md`.

Em instalações existentes, o Worker aplica a migração aditiva no primeiro pedido à API de administração ou ferramenta MCP. O fluxo OAuth de produção depende de o servidor OAuth suportar PKCE e CIMD ou Dynamic Client Registration, e de aceitar o callback HTTPS configurado no Site.
