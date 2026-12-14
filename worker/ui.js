import { RELEASE_VERSION } from "./version.js";

export function operationRiskClass(risk) {
  if (risk === "read") return "read";
  if (risk === "write") return "write";
  return "";
}

export const page = `<!doctype html>
<html lang="pt-PT">
  <head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Destination Manager</title>
    <style>
      :root { color-scheme: dark; font: 16px/1.5 system-ui, sans-serif; background: #10151b; color: #eef4fa; }
      * { box-sizing: border-box; }
      body { margin: 0; min-height: 100vh; padding: 28px 18px 56px; }
      main { width: min(100%, 920px); margin: 0 auto; }
      h1 { font-size: clamp(2rem, 5vw, 2.8rem); margin: 0 0 8px; line-height: 1.1; }
      h2 { font-size: 1.3rem; margin: 0 0 18px; }
      p, .muted { color: #bdc9d5; }
      .eyebrow { color: #9ce5b5; font-weight: 650; letter-spacing: .04em; }
      .card { margin-top: 24px; padding: clamp(18px, 4vw, 28px); border: 1px solid #354354; border-radius: 16px; background: #18212b; }
      form { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
      label { display: grid; gap: 6px; color: #dce5ed; }
      label.full, .actions, .auth-fields, #message { grid-column: 1 / -1; }
      input, select, button { min-height: 46px; padding: 10px 12px; border: 1px solid #526276; border-radius: 8px; font: inherit; }
      input, select { width: 100%; background: #0e141b; color: #f5f8fb; }
      input:focus-visible, select:focus-visible, button:focus-visible { outline: 2px solid #72c7ff; outline-offset: 2px; }
      button { cursor: pointer; color: #10151b; background: #9ce5b5; border-color: transparent; font-weight: 700; }
      button.secondary { color: #eef4fa; background: #263545; border-color: #526276; }
      button.danger { color: #ffd2cc; background: #492b2b; border-color: #79413d; }
      .actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
      .auth-fields { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 14px; }
      .destinations { display: grid; gap: 12px; }
      .destination { border: 1px solid #354354; border-radius: 12px; padding: 16px; background: #121a22; }
      .destination h3 { margin: 0; overflow-wrap: anywhere; }
      .destination code { display: block; color: #8bd5ff; margin: 5px 0; overflow-wrap: anywhere; }
      .destination .tools { color: #c4cfda; font-size: .95rem; }
      .operation.write { border-left: 3px solid #ff9a90; padding-left: 10px; }
      .operation.read { border-left: 3px solid #72c7ff; padding-left: 10px; }
      .operation { border-top: 1px solid #354354; margin-top: 10px; padding-top: 10px; }
      .operation code { display: inline; margin: 0; }
      .destination-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
      .destination-actions button { min-height: 40px; }
      #message { min-height: 24px; margin: 0; color: #9ce5b5; }
      #message.error { color: #ff9a90; }
      .notice { border-left: 3px solid #72c7ff; padding: 10px 14px; background: #122332; }
      .hidden { display: none; }
      @media (max-width: 640px) { form, .auth-fields { grid-template-columns: 1fr; } }
    </style>
  </head>
  <body>
    <main>
      <p class="eyebrow">MCP destination gateway · versão ${RELEASE_VERSION}</p>
      <h1>Destination Manager</h1>
      <p>Regista servidores MCP para a tua conta e descobre as operações que disponibilizam.</p>
      <p class="notice">As credenciais são cifradas e nunca são devolvidas ao browser nem ao modelo. Criação de ecrãs e envio de prompts são ações de escrita: o plugin pede confirmação antes de as executar.</p>

      <section class="card" aria-labelledby="form-title">
        <h2 id="form-title">Adicionar destino</h2>
        <form id="destination-form">
          <label>Nome
            <input id="name" name="name" maxlength="80" required placeholder="API destination" autocomplete="organization-title">
          </label>
          <label>Endpoint MCP (HTTPS; necessário para prompts, opcional para APIs apenas REST)
            <input id="endpoint" name="endpoint" type="url" maxlength="2048" placeholder="https://example.com/mcp" autocomplete="url">
          </label>
          <label>URL Swagger / OpenAPI JSON (opcional)
            <input id="openapi-url" name="openapi_url" type="url" maxlength="2048" placeholder="https://api.example.com/openapi.json" autocomplete="url">
          </label>
          <label class="full">Token MCP de escrita (opcional, se diferente da credencial API)
            <input id="mcp-token" type="password" autocomplete="new-password" spellcheck="false" placeholder="Deixa vazio para reutilizar a credencial API guardada">
          </label>
          <p class="full muted">Um token MCP só de leitura não permite enviar prompts. Usa um token com escrita neste campo. A criação de sessões via REST usa a credencial API principal.</p>
          <label class="full">Tipo de autenticação
            <select id="auth-type" name="auth_type">
              <option value="bearer">Bearer token</option>
              <option value="api_key">API key em header</option>
              <option value="basic">Basic username/password</option>
              <option value="oauth2_client_credentials">OAuth 2.0 client credentials</option>
              <option value="none">Sem autenticação</option>
            </select>
          </label>
          <div class="auth-fields" id="auth-fields"></div>
          <p class="full muted" id="secret-note">O campo secreto fica vazio ao editar. Deixa-o vazio para manter a chave guardada.</p>
          <div class="actions">
            <button type="submit" id="save-button">Guardar destino</button>
            <button type="button" class="secondary hidden" id="cancel-edit">Cancelar edição</button>
            <p id="message" role="status" aria-live="polite"></p>
          </div>
        </form>
      </section>

      <section class="card" aria-labelledby="destinations-title">
        <h2 id="destinations-title">Destinos registados</h2>
        <label class="full">Filtrar por nome, URL, operação ou descrição
          <input id="destination-filter" type="search" placeholder="Ex.: utilizadores, /v1/items, listar" autocomplete="off">
        </label>
        <div class="destinations" id="destinations"><p class="muted">A carregar…</p></div>
      </section>
    </main>
    <script>
      const $ = (id) => document.getElementById(id);
      const operationRiskClass = ${operationRiskClass.toString()};
      let editingId = null;
      let destinations = [];
      const authType = $("auth-type");
      const authFields = $("auth-fields");
      const setMessage = (message, error = false) => {
        $("message").textContent = message;
        $("message").classList.toggle("error", error);
      };
      const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

      function renderAuthFields() {
        const type = authType.value;
        const secret = (label, id, type = "password", autocomplete = "new-password") => '<label>' + label + '<input id="' + id + '" type="' + type + '" autocomplete="' + autocomplete + '" spellcheck="false"></label>';
        if (type === "none") { authFields.innerHTML = '<p class="full muted">Este destino não exige credenciais.</p>'; return; }
        if (type === "bearer") { authFields.innerHTML = secret("Bearer token", "credential-token"); return; }
        if (type === "api_key") { authFields.innerHTML = '<label>Nome do header<input id="credential-header" value="X-API-Key" autocomplete="off"></label>' + secret("API key", "credential-key"); return; }
        if (type === "basic") { authFields.innerHTML = '<label>Username<input id="credential-username" autocomplete="username"></label>' + secret("Password", "credential-password", "password", "current-password"); return; }
        authFields.innerHTML = '<label>URL do token OAuth<input id="credential-token-url" type="url" placeholder="https://identity.example.com/oauth/token" autocomplete="url"></label><label>Client ID<input id="credential-client-id" autocomplete="off"></label>' + secret("Client secret", "credential-client-secret") + '<label>Scope (opcional)<input id="credential-scope" autocomplete="off"></label>';
      }

      function readCredentials() {
        if (authType.value === "none") return {};
        if (authType.value === "bearer") return { token: $("credential-token").value };
        if (authType.value === "api_key") return { header_name: $("credential-header").value, key: $("credential-key").value };
        if (authType.value === "basic") return { username: $("credential-username").value, password: $("credential-password").value };
        return { token_url: $("credential-token-url").value, client_id: $("credential-client-id").value, client_secret: $("credential-client-secret").value, scope: $("credential-scope").value };
      }

      async function api(path, options = {}) {
        const response = await fetch(path, { ...options, headers: { "content-type": "application/json", ...(options.headers || {}) } });
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error?.message || body.error || "Pedido falhou (HTTP " + response.status + ")");
        return body;
      }

      async function loadDestinations() {
        const query = $("destination-filter").value.trim();
        const body = await api("/api/destinations" + (query ? "?query=" + encodeURIComponent(query) : ""), { method: "GET", headers: {} });
        destinations = body.destinations;
        const host = $("destinations");
        if (!destinations.length) { host.innerHTML = '<p class="muted">Sem destinos que correspondam ao filtro.</p>'; return; }
        host.innerHTML = destinations.map((item) => '<article class="destination"><h3>' + esc(item.name) + '</h3><code>' + esc(item.openapi_url || item.endpoint) + '</code>' + (item.mcp_endpoint ? '<code>' + esc(item.mcp_endpoint) + '</code>' : '') + '<div class="tools">' + esc(item.auth_type_label) + ' · ' + (item.enabled ? 'ativo' : 'desativado') + ' · ' + item.tools.length + ' operações' + (item.has_credentials ? ' · credencial API protegida' : '') + (item.has_mcp_credentials ? ' · credencial MCP protegida' : '') + '</div>' + (item.tools.length ? item.tools.map((tool) => '<div class="operation' + (operationRiskClass(tool.risk) ? ' ' + operationRiskClass(tool.risk) : '') + '"><strong>' + esc(tool.name) + '</strong> · <code>' + esc(tool.method ? tool.call_format : tool.name) + '</code>' + (tool.requires_confirmation ? ' · <strong>escrita; requer confirmação</strong>' : '') + (tool.execution_supported === false ? ' · <strong>listada; não executável por este plugin</strong>' : '') + '<div class="tools">' + esc(tool.description || 'Sem descrição na especificação.') + '</div></div>').join("") : '<div class="tools">Ainda não descobertas</div>') + '<div class="destination-actions"><button class="secondary" data-action="discover" data-id="' + esc(item.id) + '">Atualizar operações</button><button class="secondary" data-action="edit" data-id="' + esc(item.id) + '">Editar</button><button class="danger" data-action="delete" data-id="' + esc(item.id) + '">Remover destino</button></div></article>').join("");
      }

      function resetForm() {
        editingId = null;
        $("destination-form").reset();
        $("endpoint").value = "";
        $("openapi-url").value = "";
        $("mcp-token").value = "";
        $("form-title").textContent = "Adicionar destino";
        $("save-button").textContent = "Guardar destino";
        $("cancel-edit").classList.add("hidden");
        $("secret-note").classList.add("hidden");
        renderAuthFields();
      }

      authType.addEventListener("change", renderAuthFields);
      $("cancel-edit").addEventListener("click", resetForm);
      let filterTimer;
      $("destination-filter").addEventListener("input", () => { clearTimeout(filterTimer); filterTimer = setTimeout(() => loadDestinations().catch((error) => setMessage(error.message, true)), 200); });
      $("destination-form").addEventListener("submit", async (event) => {
        event.preventDefault();
        setMessage("A guardar…");
        try {
          const payload = { name: $("name").value, endpoint: $("endpoint").value, mcp_endpoint: $("endpoint").value, openapi_url: $("openapi-url").value, auth_type: authType.value, credentials: readCredentials(), enabled: true };
          if ($("mcp-token").value) payload.mcp_token = $("mcp-token").value;
          await api(editingId ? "/api/destinations/" + encodeURIComponent(editingId) : "/api/destinations", { method: editingId ? "PUT" : "POST", body: JSON.stringify(payload) });
          resetForm();
          setMessage("Destino guardado. Usa Testar e descobrir para validar a ligação.");
          await loadDestinations();
        } catch (error) { setMessage(error.message, true); }
      });

      $("destinations").addEventListener("click", async (event) => {
        const button = event.target.closest("button[data-action]");
        if (!button) return;
        const item = destinations.find((destination) => destination.id === button.dataset.id);
        if (!item) return;
        if (button.dataset.action === "edit") {
          editingId = item.id;
          $("name").value = item.name;
          $("endpoint").value = item.openapi_url ? (item.mcp_endpoint || "") : item.endpoint;
          $("openapi-url").value = item.openapi_url || "";
          $("mcp-token").value = "";
          authType.value = item.auth_type;
          renderAuthFields();
          if (item.auth_type === "api_key") $("credential-header").value = item.header_name || "X-API-Key";
          if (item.auth_type === "basic") $("credential-username").value = item.username || "";
          if (item.auth_type === "oauth2_client_credentials") {
            $("credential-token-url").value = item.token_url || "";
            $("credential-client-id").value = item.client_id || "";
            $("credential-scope").value = item.scope || "";
          }
          $("form-title").textContent = "Editar destino";
          $("save-button").textContent = "Guardar alterações";
          $("cancel-edit").classList.remove("hidden");
          $("secret-note").classList.remove("hidden");
          $("name").focus();
          return;
        }
        if (button.dataset.action === "delete") {
          if (!confirm("Remover " + item.name + " e a credencial cifrada?")) return;
          try { await api("/api/destinations/" + encodeURIComponent(item.id), { method: "DELETE" }); setMessage("Destino removido."); await loadDestinations(); }
          catch (error) { setMessage(error.message, true); }
          return;
        }
        button.disabled = true;
        button.textContent = "A testar…";
        try {
          const result = await api("/api/destinations/" + encodeURIComponent(item.id) + "/discover", { method: "POST", body: "{}" });
          setMessage("Ligação validada: " + result.discovered_tools + " operações de leitura descobertas.");
          await loadDestinations();
        } catch (error) { setMessage(error.message, true); }
        finally { button.disabled = false; button.textContent = "Testar e descobrir"; }
      });

      renderAuthFields();
      loadDestinations().catch((error) => { $("destinations").innerHTML = '<p class="error">' + esc(error.message) + '</p>'; });
    </script>
  </body>
</html>`;
