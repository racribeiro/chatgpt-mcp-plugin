# Home Assistant MCP com HTTPS e porta explícita

O Destination Manager aceita endpoints HTTPS com ou sem porta explícita. Para o Home Assistant, o URL MCP usa `/api/mcp` em minúsculas; uma instalação diretamente acessível na porta 8123 pode ser registada como `https://ha.example.net:8123/api/mcp`. O hostname continua a ter de ser público e resolver apenas para IPs públicos, e o certificado TLS tem de ser válido.

A aceitação da URL não abre portas na rede nem altera o proxy. O destino tem de aceitar HTTPS nessa porta e o runtime de publicação tem de conseguir alcançá-la. Se o hostname estiver atrás de um proxy CDN, confirme que esse proxy suporta a porta escolhida. Por exemplo, a Cloudflare não inclui 8123 entre as portas HTTPS suportadas pelo proxy; para essa porta use DNS-only com as proteções adequadas ou termine TLS num proxy na porta 443. [Portas suportadas pela Cloudflare](https://developers.cloudflare.com/fundamentals/reference/network-ports/).

## Reverse proxy

**Opção recomendada: reverse proxy em 443.** Use um hostname público dedicado e um certificado TLS válido. Mantenha 8123 acessível apenas ao proxy e à rede interna. Encaminhe o host completo para o Home Assistant, porque a autenticação OAuth nativa também usa caminhos fora de `/api/mcp`.

Exemplo Caddy, quando o proxy e o Home Assistant partilham a máquina e o serviço escuta em `127.0.0.1:8123`:

```caddyfile
ha.example.net {
    reverse_proxy 127.0.0.1:8123
}
```

Caddy obtém e renova o certificado TLS. Se o proxy estiver noutro contentor ou máquina, substitua `127.0.0.1:8123` pelo endereço privado correto e autorize apenas esse proxy na configuração do Home Assistant. Não encaminhe a porta interna 8123 diretamente para a Internet.

No Home Assistant, integre estas opções no bloco `http:` existente (não crie um segundo bloco) para confiar no proxy e nos cabeçalhos encaminhados. Exemplo para proxy local; use o endereço ou CIDR mínimo correspondente à rede real do proxy:

```yaml
http:
  use_x_forwarded_for: true
  trusted_proxies:
    - 127.0.0.1
```

Em **Settings > System > Network**, defina o External URL para a origem HTTPS pública exata usada pelo Destination Manager. A correspondência do hostname e os cabeçalhos `X-Forwarded-Host` e `X-Forwarded-Proto` são necessários para que a descoberta OAuth anuncie URLs coerentes. As instruções de proxy e trusted proxies estão na [documentação HTTP do Home Assistant](https://www.home-assistant.io/integrations/http/).

**Ligação direta na porta 8123.** Também pode registar `https://ha.example.net:8123/api/mcp` se o Home Assistant estiver configurado para servir HTTPS na porta 8123, o certificado incluir o hostname público e a rede permitir a ligação. Não use esse URL se o serviço nessa porta só falar HTTP.

## Registar no Destination Manager

1. Ative a integração **Model Context Protocol** no Home Assistant.
2. Em **Settings > System > AI**, copie a Main URL. Confirme que usa `https://` e termina em `/api/mcp` (minúsculas). Conforme a configuração, o URL pode ser `https://ha.example.net/api/mcp` ou `https://ha.example.net:8123/api/mcp`.
3. Crie o destino no Destination Manager com esse MCP endpoint.
4. Se escolher **Bearer**, cole o Long-Lived Access Token no campo protegido da interface do Destination Manager. O token não deve aparecer no URL, neste ficheiro, em logs, no repositório ou numa mensagem. A interface cifra as credenciais antes de as guardar.
5. Se preferir autenticação interativa, escolha OAuth no browser quando disponível. O servidor MCP do Home Assistant suporta OAuth 2.0 com PKCE e client ID metadata; confirme que a versão instalada e a configuração externa completam o fluxo.
6. Use **Atualizar operações** ou `refresh_destination`. Confirme que o estado do catálogo MCP é `fresh` e que as ferramentas esperadas aparecem.

O Home Assistant documenta `/api/mcp` como o endpoint do servidor e recomenda copiar o URL na página de configuração da integração. O endpoint oferece ferramentas conforme os conjuntos ativados e permissões do utilizador autenticado.

## Verificação

- DNS público do hostname aponta para o proxy e o certificado é válido.
- O endereço configurado responde em HTTPS na porta indicada e apresenta um certificado válido para o hostname.
- Quando se usa reverse proxy, a porta interna 8123 não está exposta publicamente e o proxy encaminha `/api/mcp` e os caminhos de autenticação sem remover `/api` nem alterar o hostname.
- A descoberta do Destination Manager completa e mostra as ferramentas MCP; erros de autenticação ou descoberta devem ser corrigidos no Home Assistant/proxy antes de repetir.

A descoberta automatizada de integração depende do Home Assistant e da rede do utilizador. Os testes locais do Destination Manager usam um servidor MCP simulado e não contactam uma instalação real nem guardam credenciais. A Cloudflare Workers documenta suporte a portas personalizadas para subpedidos `fetch`, sujeito à data/flags de compatibilidade e ao tipo de proxy da origem; a porta precisa de ser verificada no runtime publicado. [Compatibilidade de portas personalizadas](https://developers.cloudflare.com/workers/configuration/compatibility-flags/).
