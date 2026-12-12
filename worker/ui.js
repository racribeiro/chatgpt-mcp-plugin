import { RELEASE_VERSION } from "./version.js";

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
      input[type=checkbox] { width: auto; min-height: auto; accent-color: #9ce5b5; }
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
      <p>Regista destinos OpenAPI, MCP ou híbridos. Indica pelo menos um URL; os dois são opcionais individualmente e podes preencher ambos.</p>
      <p class="notice">As credenciais são cifradas e nunca são devolvidas ao browser nem ao modelo. Criação de ecrãs e envio de prompts são ações de escrita: o plugin pede confirmação antes de as executar.</p>

      <section class="card" aria-labelledby="form-title">
        <h2 id="form-title">Adicionar destino</h2>
        <form id="destination-form">
          <label>Nome
            <input id="name" name="name" maxlength="80" required placeholder="Screen Manager" autocomplete="organization-title">
          </label>
          <label>Endpoint MCP (opcional)
            <input id="endpoint" name="mcp_endpoint" type="url" maxlength="2048" placeholder="https://example.com/mcp" autocomplete="url">
          </label>
          <label>URL Swagger / OpenAPI JSON (opcional)
            <input id="openapi-url" name="openapi_url" type="url" maxlength="2048" placeholder="https://api.example.com/openapi.json" autocomplete="url">
          </label>
          <label class="full">Tipo de autenticação MCP (opcional; vazio reutiliza a autenticação principal)
            <select id="mcp-auth-type" name="mcp_auth_type">
              <option value="">Reutilizar autenticação principal</option>
              <option value="bearer">Bearer token</option>
              <option value="api_key">API key em header</option>
              <option value="basic">Basic username/password</option>
              <option value="oauth2_client_credentials">OAuth 2.0 client credentials</option>
              <option value="oauth">OAuth 2.1 no browser</option>
              <option value="none">Sem autenticação</option>
            </select>
          </label>
          <div class="auth-fields hidden" id="mcp-auth-fields"></div>
          <p class="full muted">A autenticação principal é usada pelo OpenAPI. Para um destino híbrido, a autenticação MCP pode ser configurada em separado.</p>
          <label class="full">Tipo de autenticação
            <select id="auth-type" name="auth_type">
              <option value="bearer">Bearer token</option>
              <option value="api_key">API key em header</option>
              <option value="basic">Basic username/password</option>
              <option value="oauth2_client_credentials">OAuth 2.0 client credentials</option>
              <option value="oauth">OAuth 2.1 (autorizar no browser)</option>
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
      let editingId = null;
      let destinations = [];
      const authType = $("auth-type");
      const authFields = $("auth-fields");
      const mcpAuthType = $("mcp-auth-type");
      const mcpAuthFields = $("mcp-auth-fields");
      const mcpEndpoint = $("endpoint");
      const openapiUrl = $("openapi-url");
      const endpointForm = $("destination-form");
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
        if (type === "oauth") { authFields.innerHTML = '<p class="full muted">Após guardar o destino, usa a ação Autorizar para abrir o fornecedor OAuth num browser. Não introduzas passwords ou códigos OAuth aqui.</p>'; return; }
        authFields.innerHTML = '<label>URL do token OAuth<input id="credential-token-url" type="url" placeholder="https://identity.example.com/oauth/token" autocomplete="url"></label><label>Client ID<input id="credential-client-id" autocomplete="off"></label>' + secret("Client secret", "credential-client-secret") + '<label>Scope (opcional)<input id="credential-scope" autocomplete="off"></label>';
      }

      function renderMcpAuthFields() {
        const type = mcpAuthType.value;
        mcpAuthFields.classList.toggle("hidden", !type || type === "none" || type === "oauth");
        const secret = (label, id) => '<label>' + label + '<input id="' + id + '" type="password" autocomplete="new-password" spellcheck="false"></label>';
        if (!type || type === "none" || type === "oauth") { mcpAuthFields.innerHTML = type === "oauth" ? '<p class="full muted">A autorização OAuth será iniciada no browser depois de guardar o destino.</p>' : ''; return; }
        if (type === "bearer") { mcpAuthFields.innerHTML = secret("Token MCP", "mcp-credential-token"); return; }
        if (type === "api_key") { mcpAuthFields.innerHTML = '<label>Header MCP<input id="mcp-credential-header" value="X-API-Key" autocomplete="off"></label>' + secret("API key MCP", "mcp-credential-key"); return; }
        if (type === "basic") { mcpAuthFields.innerHTML = '<label>Username MCP<input id="mcp-credential-username" autocomplete="username"></label>' + secret("Password MCP", "mcp-credential-password"); return; }
        mcpAuthFields.innerHTML = '<label>URL do token MCP<input id="mcp-credential-token-url" type="url" autocomplete="url"></label><label>Client ID MCP<input id="mcp-credential-client-id" autocomplete="off"></label>' + secret("Client secret MCP", "mcp-credential-client-secret") + '<label>Scope MCP (opcional)<input id="mcp-credential-scope" autocomplete="off"></label>';
      }

      function readCredentials() {
        if (authType.value === "none") return {};
        if (authType.value === "bearer") return { token: $("credential-token").value };
        if (authType.value === "api_key") return { header_name: $("credential-header").value, key: $("credential-key").value };
        if (authType.value === "basic") return { username: $("credential-username").value, password: $("credential-password").value };
        if (authType.value === "oauth") return {};
        return { token_url: $("credential-token-url").value, client_id: $("credential-client-id").value, client_secret: $("credential-client-secret").value, scope: $("credential-scope").value };
      }

      function readMcpCredentials() {
        if (mcpAuthType.value === "none" || mcpAuthType.value === "oauth" || !mcpAuthType.value) return {};
        if (mcpAuthType.value === "bearer") return { token: $("mcp-credential-token").value };
        if (mcpAuthType.value === "api_key") return { header_name: $("mcp-credential-header").value, key: $("mcp-credential-key").value };
        if (mcpAuthType.value === "basic") return { username: $("mcp-credential-username").value, password: $("mcp-credential-password").value };
        return { token_url: $("mcp-credential-token-url").value, client_id: $("mcp-credential-client-id").value, client_secret: $("mcp-credential-client-secret").value, scope: $("mcp-credential-scope").value };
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
        renderDestinations();
      }

      function renderDestinations() {
        const host = $("destinations");
        if (!destinations.length) { host.innerHTML = '<p class="muted">Sem destinos que correspondam ao filtro.</p>'; return; }
        host.innerHTML = destinations.map((item) => '<article class="destination" data-destination-id="' + esc(item.id) + '"><h3>' + esc(item.name) + ' · ' + esc(item.protocol) + '</h3>' + (item.openapi_url ? '<code>OpenAPI: ' + esc(item.openapi_url) + '</code>' : '') + (item.mcp_endpoint || item.protocol === 'mcp' ? '<code>MCP: ' + esc(item.mcp_endpoint || item.endpoint) + '</code>' : '') + '<div class="tools">' + esc(item.auth_type_label) + (item.mcp_endpoint ? ' · MCP: ' + esc(item.mcp_auth_type_label) : '') + ' · catálogo ' + esc(item.discovery_status || 'unknown') + (item.protocol_version ? ' · MCP ' + esc(item.protocol_version) : '') + ' · ' + (item.operation_count ?? item.tools.length) + ' operações' + (item.has_credentials ? ' · credencial API protegida' : '') + (item.has_mcp_credentials ? ' · credencial MCP protegida' : '') + '</div>' + (item.tools.length ? item.tools.map((tool) => '<div class="operation' + (tool.risk === 'write' ? ' write' : '') + '"><strong>' + esc(tool.name) + '</strong> · <code>' + esc(tool.operation_id) + '</code> · ' + esc(tool.source) + (tool.stale ? ' · <strong>catálogo desatualizado</strong>' : '') + (tool.method ? ' · <code>' + esc(tool.call_format) + '</code>' : '') + (tool.requires_confirmation ? ' · <strong>escrita; requer confirmação</strong>' : '') + (tool.execution_supported === false ? ' · <strong>não executável até autorização local</strong>' : '') + '<div class="tools">' + esc(tool.description || 'Sem descrição na especificação.') + '</div>' + (tool.source === 'mcp' && tool.risk === 'read' && !tool.stale ? '<label><input type="checkbox" data-allow-operation="' + esc(tool.operation_id) + '" ' + (item.read_allowlist.includes(tool.operation_id) ? 'checked' : '') + '> Autorizar execução de leitura</label>' : '') + '</div>').join("") : '<div class="tools">Ainda não descobertas</div>') + (item.next_operation_cursor != null ? '<button class="secondary" data-action="operations" data-id="' + esc(item.id) + '" data-cursor="' + esc(item.next_operation_cursor) + '">Carregar operações</button>' : '') + (item.operations_cursor != null ? '<button class="secondary" data-action="more-operations" data-id="' + esc(item.id) + '" data-cursor="' + esc(item.operations_cursor) + '">Mais operações</button>' : '') + '<div class="destination-actions"><button class="secondary" data-action="discover" data-id="' + esc(item.id) + '">Atualizar catálogo</button>' + ((item.auth_type === 'oauth' || item.mcp_auth_type === 'oauth') ? '<button class="secondary" data-action="oauth" data-id="' + esc(item.id) + '">Autorizar no browser</button>' : '') + (item.tools.some((tool) => tool.source === 'mcp' && tool.risk === 'read' && !tool.stale) ? '<button class="secondary" data-action="allowlist" data-id="' + esc(item.id) + '">Guardar allowlist</button>' : '') + '<button class="secondary" data-action="edit" data-id="' + esc(item.id) + '">Editar</button><button class="danger" data-action="delete" data-id="' + esc(item.id) + '">Remover destino</button></div></article>').join("");
      }

      async function loadOperations(item, cursor) {
        const query = $("destination-filter").value.trim();
        const params = new URLSearchParams({ cursor: cursor ?? "0", limit: "20" });
        if (query) params.set("query", query);
        const result = await api("/api/destinations/" + encodeURIComponent(item.id) + "/operations?" + params.toString(), { method: "GET", headers: {} });
        item.tools = cursor === "0" ? result.operations : [...item.tools, ...result.operations];
        item.operation_count = result.total;
        item.next_operation_cursor = null;
        item.operations_cursor = result.next_cursor;
        renderDestinations();
      }

      function resetForm() {
        editingId = null;
        $("destination-form").reset();
        $("endpoint").value = "";
        $("openapi-url").value = "";
        mcpAuthType.value = "";
        $("form-title").textContent = "Adicionar destino";
        $("save-button").textContent = "Guardar destino";
        $("cancel-edit").classList.add("hidden");
        $("secret-note").classList.add("hidden");
        renderAuthFields();
        renderMcpAuthFields();
      }

      authType.addEventListener("change", renderAuthFields);
      mcpAuthType.addEventListener("change", renderMcpAuthFields);
      $("cancel-edit").addEventListener("click", resetForm);
      let filterTimer;
      $("destination-filter").addEventListener("input", () => { clearTimeout(filterTimer); filterTimer = setTimeout(() => loadDestinations().catch((error) => setMessage(error.message, true)), 200); });
      $("destination-form").addEventListener("submit", async (event) => {
        event.preventDefault();
        const hasEndpoint = Boolean(mcpEndpoint.value.trim() || openapiUrl.value.trim());
        mcpEndpoint.setCustomValidity(hasEndpoint ? "" : "Indica pelo menos um endpoint MCP ou URL OpenAPI.");
        openapiUrl.setCustomValidity(hasEndpoint ? "" : "Indica pelo menos um endpoint MCP ou URL OpenAPI.");
        if (!endpointForm.reportValidity()) return;
        setMessage("A guardar…");
        try {
          const payload = { name: $("name").value, mcp_endpoint: $("endpoint").value, openapi_url: $("openapi-url").value, auth_type: authType.value, credentials: readCredentials(), enabled: true };
          if (mcpAuthType.value) {
            payload.mcp_auth_type = mcpAuthType.value;
            const mcpCredentials = readMcpCredentials();
            if (!editingId || ["none", "oauth"].includes(mcpAuthType.value) || Object.values(mcpCredentials).some(Boolean)) payload.mcp_credentials = mcpCredentials;
          }
          await api(editingId ? "/api/destinations/" + encodeURIComponent(editingId) : "/api/destinations", { method: editingId ? "PUT" : "POST", body: JSON.stringify(payload) });
          resetForm();
          setMessage("Destino guardado. Confirma o estado da descoberta na lista abaixo.");
          await loadDestinations();
        } catch (error) { setMessage(error.message, true); }
      });
      for (const field of [mcpEndpoint, openapiUrl]) field.addEventListener("input", () => {
        if (mcpEndpoint.value.trim() || openapiUrl.value.trim()) {
          mcpEndpoint.setCustomValidity("");
          openapiUrl.setCustomValidity("");
        }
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
          authType.value = item.auth_type;
          mcpAuthType.value = item.mcp_auth_type || "";
          renderAuthFields();
          renderMcpAuthFields();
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
        if (button.dataset.action === "operations" || button.dataset.action === "more-operations") {
          button.disabled = true;
          try { await loadOperations(item, button.dataset.cursor); }
          catch (error) { setMessage(error.message, true); }
          finally { button.disabled = false; }
          return;
        }
        if (button.dataset.action === "allowlist") {
          const article = button.closest("article");
          const inputs = [...article.querySelectorAll("input[data-allow-operation]")];
          const visible = new Set(inputs.map((input) => input.dataset.allowOperation));
          const operation_ids = [...item.read_allowlist.filter((operationId) => !visible.has(operationId)), ...inputs.filter((input) => input.checked).map((input) => input.dataset.allowOperation)];
          button.disabled = true;
          try {
            await api("/api/destinations/" + encodeURIComponent(item.id) + "/allowlist", { method: "PUT", body: JSON.stringify({ operation_ids }) });
            setMessage("Allowlist de leitura guardada.");
            await loadDestinations();
          } catch (error) { setMessage(error.message, true); }
          finally { button.disabled = false; }
          return;
        }
        if (button.dataset.action === "oauth") {
          const popup = window.open("about:blank", "destination-manager-oauth", "popup,width=600,height=720");
          if (!popup) { setMessage("Permite pop-ups para iniciar OAuth.", true); return; }
          try {
            const response = await api("/api/destinations/" + encodeURIComponent(item.id) + "/oauth/start", { method: "POST", body: "{}" });
            popup.location = response.authorization_url;
          } catch (error) { popup.close(); setMessage(error.message, true); }
          return;
        }
        if (button.dataset.action === "delete") {
          if (!confirm("Remover " + item.name + " e a credencial cifrada?")) return;
          try { await api("/api/destinations/" + encodeURIComponent(item.id), { method: "DELETE" }); setMessage("Destino removido."); await loadDestinations(); }
          catch (error) { setMessage(error.message, true); }
          return;
        }
        button.disabled = true;
        button.textContent = "A atualizar…";
        try {
          const result = await api("/api/destinations/" + encodeURIComponent(item.id) + "/discover", { method: "POST", body: "{}" });
          setMessage("Catálogo atualizado: " + (result.discovery_status || result.status) + ".");
          await loadDestinations();
        } catch (error) { setMessage(error.message, true); }
        finally { button.disabled = false; button.textContent = "Atualizar catálogo"; }
      });

      window.addEventListener("message", (event) => {
        if (event.origin !== window.location.origin || event.data?.type !== "destination-manager-oauth") return;
        setMessage(event.data.status === "ok" ? "OAuth autorizado; a atualizar catálogo…" : (event.data.message || "OAuth falhou."), event.data.status !== "ok");
        if (event.data.status === "ok") loadDestinations().catch((error) => setMessage(error.message, true));
      });

      renderAuthFields();
      renderMcpAuthFields();
      loadDestinations().catch((error) => { $("destinations").innerHTML = '<p class="error">' + esc(error.message) + '</p>'; });
    </script>
  </body>
</html>`;
