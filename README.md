# Destination Manager

Gateway MCP para registar destinos MCP, OpenAPI ou híbridos. Um registo tem de indicar pelo menos um endpoint; pode indicar ambos. O catálogo conserva as ferramentas MCP e as operações OpenAPI por origem, com schemas, descrições e formatos de chamada.

## Configuração

Use a interface do Site ou `add_destination`. Os campos MCP e OpenAPI são opcionais individualmente, mas não podem ficar ambos vazios. `list_destinations` apresenta todos os destinos e operações; o filtro é opcional. `refresh_destination` atualiza um destino e `refreshb` atualiza todos. `remove_destination` remove um destino.

Autenticação disponível:

- **Bearer**, **API key**, **Basic** ou **sem autenticação**.
- **OAuth 2.0 client credentials** para destinos configurados com credenciais de cliente.
- **OAuth no browser** para MCP: inicia authorization code com PKCE, valida o callback e guarda tokens cifrados. Tokens expirados são renovados quando existe refresh token; caso contrário, é necessária nova autorização.

Credenciais e tokens são cifrados com AES-GCM antes de serem guardados em D1. A chave `DESTINATION_ENCRYPTION_KEY` é um segredo do Site; nunca a guardes no repositório.

## Operações

`execute` só pode chamar operações OpenAPI GET ou ferramentas MCP que anunciem `readOnlyHint: true` e estejam na allowlist local do destino. `set_read_allowlist` altera essa allowlist. As operações de escrita MCP são listadas com os respetivos schemas, mas não são executadas por `execute`. As operações de escrita específicas do Screen Manager continuam disponíveis através de ferramentas próprias com confirmação.

`write_project_file` cria ficheiros no projeto mapeado para a sessão Screen Manager. Para substituir um ficheiro, leia-o primeiro e forneça o `expected_sha256` atual. O Destination Manager valida caminhos relativos e delega permissões, escrita atómica e comparação SHA-256 ao Screen Manager. `send_input` aceita `inputs` como lista ordenada de strings e `delay_ms` (200 ms por omissão), além do formato anterior enquanto o destino ainda o anunciar. Endpoints HTTPS aceitam porta explícita quando necessária; consulte [docs/home-assistant-mcp.md](docs/home-assistant-mcp.md) para configurar o Home Assistant em `/api/mcp` com ligação direta na porta 8123 ou reverse proxy.
Uma atualização falhada mantém o último catálogo dessa origem marcado como desatualizado. Ferramentas desse catálogo não podem ser executadas até uma atualização bem-sucedida. Alterações materiais ao catálogo invalidam as autorizações locais correspondentes.

## Segurança e armazenamento

- Os endpoints e servidores OAuth têm de usar HTTPS público. URLs locais/privados e redirecionamentos são bloqueados.
- A descoberta MCP usa o SDK oficial, negocia versões atuais e anteriores, percorre páginas com limites e mantém schemas e anotações.
- Erros JSON-RPC remotos são devolvidos com código, mensagem e dados originais.
- Respostas remotas têm limites de tamanho e timeout; cabeçalhos de autenticação não são registados.

## Desenvolvimento

Requer Node.js 22 ou superior. Instala as dependências do projeto com `npm install`.

```sh
npm test
npm run build
```

Os testes usam destinos MCP e OAuth simulados. O build cria o bundle em `dist/server/` e valida o manifesto em `dist/.openai/hosting.json`.

## Publicação

Em instalações existentes, o Worker aplica de forma aditiva as alterações de schema na primeira chamada à API de administração ou a uma ferramenta MCP. `drizzle/0004_native_mcp_catalog.sql` documenta a migração equivalente para execução manual. Configura `DESTINATION_ENCRYPTION_KEY` com 32 bytes codificados em Base64. Depois publica o Site pelo fluxo de Sites; a publicação atualiza o plugin MCP associado. Não coloques tokens, chaves ou credenciais no repositório, issues ou chat.
