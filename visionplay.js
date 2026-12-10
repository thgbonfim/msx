/******************************************************************************/
// VISION PLAY - Plugin de interação para Media Station X (MSX)
// Escrito em ES5 (TVs Samsung antigas não entendem ES6).
// Lê a lista do usuário (servidor Xtream ou link M3U) e monta os menus
// TV ao vivo, Filmes e Séries dentro do MSX.
/******************************************************************************/
(function () {
    "use strict";

    var VERSAO = "1.0.0";
    var CHAVE_CONFIG = "visionplay_msx_config";
    var TIMEOUT_MS = 25000;

    // Endereço deste próprio arquivo (sem ?query e #hash), usado nas ações
    var PLUGIN_URL = (function () {
        var href = String(window.location.href);
        var corte = href.search(/[?#]/);
        if (corte >= 0) href = href.substring(0, corte);
        if (/\.js$/i.test(href)) href = href.replace(/[^\/]*$/, "visionplay.html");
        return href;
    })();

    // Proxies usados quando o servidor da lista não libera CORS
    // ou quando o MSX está em HTTPS e a lista é HTTP.
    var PROXIES = [
        function (u) { return "https://corsproxy.io/?url=" + encodeURIComponent(u); },
        function (u) { return "https://api.allorigins.win/raw?url=" + encodeURIComponent(u); },
        function (u) { return "https://api.codetabs.com/v1/proxy/?quest=" + encodeURIComponent(u); }
    ];

    /**************************************************************************/
    // CONFIGURAÇÃO (salva no aparelho)
    /**************************************************************************/
    var memoriaConfig = null;

    function configPadrao() {
        return {
            modo: "xtream",      // "xtream" ou "m3u"
            servidor: "",        // ex: http://painel.com:8080
            usuario: "",
            senha: "",
            m3u: "",             // link completo da lista M3U
            formatoAoVivo: "m3u8" // "m3u8" ou "ts"
        };
    }

    function lerConfig() {
        var cfg = configPadrao();
        var bruto = null;
        try { bruto = window.localStorage.getItem(CHAVE_CONFIG); } catch (e) { bruto = null; }
        if (!bruto && memoriaConfig) bruto = memoriaConfig;
        if (bruto) {
            try {
                var salvo = JSON.parse(bruto);
                for (var k in cfg) {
                    if (cfg.hasOwnProperty(k) && salvo[k] != null) cfg[k] = String(salvo[k]);
                }
            } catch (e2) { /* config corrompida: usa padrão */ }
        }
        return cfg;
    }

    function salvarConfig(cfg) {
        var txt = JSON.stringify(cfg);
        memoriaConfig = txt;
        try { window.localStorage.setItem(CHAVE_CONFIG, txt); } catch (e) { /* sem localStorage: fica só na memória */ }
        limparCache();
    }

    function limparBarraFinal(s) {
        return String(s || "").replace(/^\s+|\s+$/g, "").replace(/\/+$/, "");
    }

    function servidorNormalizado(cfg) {
        var s = limparBarraFinal(cfg.servidor);
        if (s && !/^https?:\/\//i.test(s)) s = "http://" + s;
        return s;
    }

    // Se a pessoa colar um link get.php?username=...&password=..., vira Xtream
    function extrairXtreamDeM3U(url) {
        var m = /^(https?:\/\/[^\/?#]+)\/get\.php\?(.*)$/i.exec(String(url || "").replace(/^\s+|\s+$/g, ""));
        if (!m) return null;
        var params = {};
        var partes = m[2].split("&");
        for (var i = 0; i < partes.length; i++) {
            var kv = partes[i].split("=");
            try { params[decodeURIComponent(kv[0])] = decodeURIComponent(kv.slice(1).join("=")); } catch (e) { params[kv[0]] = kv.slice(1).join("="); }
        }
        if (!params.username || !params.password) return null;
        return { servidor: m[1], usuario: params.username, senha: params.password };
    }

    // Devolve a configuração efetiva: {tipo:"xtream", servidor, usuario, senha} ou {tipo:"m3u", url}
    function fonteAtual() {
        var cfg = lerConfig();
        if (cfg.modo === "m3u") {
            var xt = extrairXtreamDeM3U(cfg.m3u);
            if (xt) return { tipo: "xtream", servidor: xt.servidor, usuario: xt.usuario, senha: xt.senha, formato: cfg.formatoAoVivo };
            if (cfg.m3u) return { tipo: "m3u", url: cfg.m3u.replace(/^\s+|\s+$/g, ""), formato: cfg.formatoAoVivo };
            return null;
        }
        var srv = servidorNormalizado(cfg);
        if (srv && cfg.usuario && cfg.senha) {
            return { tipo: "xtream", servidor: srv, usuario: cfg.usuario, senha: cfg.senha, formato: cfg.formatoAoVivo };
        }
        return null;
    }

    /**************************************************************************/
    // DOWNLOAD (direto e, se falhar, pelos proxies)
    /**************************************************************************/
    function baixarUmaVez(url, ok, erro) {
        var xhr;
        try { xhr = new XMLHttpRequest(); } catch (e) { erro("XMLHttpRequest indisponível"); return; }
        var terminou = false;
        function fim(fn, arg) { if (!terminou) { terminou = true; fn(arg); } }
        try {
            xhr.open("GET", url, true);
            xhr.timeout = TIMEOUT_MS;
            xhr.onreadystatechange = function () {
                if (xhr.readyState !== 4) return;
                if (xhr.status >= 200 && xhr.status < 300 && xhr.responseText) fim(ok, xhr.responseText);
                else fim(erro, "HTTP " + xhr.status);
            };
            xhr.ontimeout = function () { fim(erro, "tempo esgotado"); };
            xhr.onerror = function () { fim(erro, "falha de rede/CORS"); };
            xhr.send();
        } catch (e2) {
            fim(erro, String(e2 && e2.message || e2));
        }
    }

    function paginaEmHttps() {
        return String(window.location.protocol).toLowerCase() === "https:";
    }

    function baixarTexto(url, ok, erro) {
        var tentativas = [];
        // Página em HTTPS não consegue ler HTTP direto (conteúdo misto): pula a tentativa direta
        if (!(paginaEmHttps() && /^http:\/\//i.test(url))) tentativas.push(url);
        for (var i = 0; i < PROXIES.length; i++) tentativas.push(PROXIES[i](url));
        var ultimoErro = "";
        var idx = 0;
        function proxima() {
            if (idx >= tentativas.length) { erro("Não foi possível baixar a lista (" + ultimoErro + ")."); return; }
            var alvo = tentativas[idx++];
            baixarUmaVez(alvo, ok, function (msg) { ultimoErro = msg; proxima(); });
        }
        proxima();
    }

    function baixarJSON(url, ok, erro) {
        baixarTexto(url, function (txt) {
            var obj;
            try { obj = JSON.parse(txt); } catch (e) { erro("O servidor não respondeu em JSON. Confira o endereço, usuário e senha."); return; }
            ok(obj);
        }, erro);
    }

    /**************************************************************************/
    // CACHE EM MEMÓRIA (evita baixar de novo a cada clique)
    /**************************************************************************/
    var cache = {};
    function limparCache() { cache = {}; listaM3U = null; }

    function comCache(chave, carregar, ok, erro) {
        if (cache[chave]) { ok(cache[chave]); return; }
        carregar(function (dados) { cache[chave] = dados; ok(dados); }, erro);
    }

    /**************************************************************************/
    // XTREAM CODES
    /**************************************************************************/
    function apiXtream(fonte, acao, extra) {
        var u = fonte.servidor + "/player_api.php?username=" + encodeURIComponent(fonte.usuario) +
            "&password=" + encodeURIComponent(fonte.senha);
        if (acao) u += "&action=" + acao;
        if (extra) u += extra;
        return u;
    }

    function urlAoVivo(fonte, id) {
        return fonte.servidor + "/live/" + encodeURIComponent(fonte.usuario) + "/" + encodeURIComponent(fonte.senha) +
            "/" + id + "." + (fonte.formato === "ts" ? "ts" : "m3u8");
    }

    function urlFilme(fonte, id, ext) {
        return fonte.servidor + "/movie/" + encodeURIComponent(fonte.usuario) + "/" + encodeURIComponent(fonte.senha) +
            "/" + id + "." + (ext || "mp4");
    }

    function urlEpisodio(fonte, id, ext) {
        return fonte.servidor + "/series/" + encodeURIComponent(fonte.usuario) + "/" + encodeURIComponent(fonte.senha) +
            "/" + id + "." + (ext || "mp4");
    }

    function comoLista(x) {
        if (!x) return [];
        if (Object.prototype.toString.call(x) === "[object Array]") return x;
        var arr = [];
        for (var k in x) if (x.hasOwnProperty(k)) arr.push(x[k]);
        return arr;
    }

    /**************************************************************************/
    // M3U
    /**************************************************************************/
    var listaM3U = null; // {live:{grupos}, vod:{...}, series:{...}}

    function atributo(linha, nome) {
        var m = new RegExp(nome + '="([^"]*)"', "i").exec(linha);
        return m ? m[1] : "";
    }

    function analisarM3U(texto) {
        var res = { live: { ordem: [], grupos: {} }, vod: { ordem: [], grupos: {} }, series: { ordem: [], grupos: {} } };
        var linhas = String(texto).split(/\r?\n/);
        var info = null;
        for (var i = 0; i < linhas.length; i++) {
            var l = linhas[i].replace(/^\s+|\s+$/g, "");
            if (!l) continue;
            if (l.indexOf("#EXTINF") === 0) {
                var virg = l.lastIndexOf(",");
                info = {
                    nome: virg >= 0 ? l.substring(virg + 1).replace(/^\s+|\s+$/g, "") : "Sem nome",
                    logo: atributo(l, "tvg-logo"),
                    grupo: atributo(l, "group-title") || "Outros"
                };
            } else if (l.charAt(0) !== "#" && info) {
                var tipo = /\/movie\//i.test(l) ? "vod" : (/\/series\//i.test(l) ? "series" : "live");
                var alvo = res[tipo];
                if (!alvo.grupos[info.grupo]) { alvo.grupos[info.grupo] = []; alvo.ordem.push(info.grupo); }
                alvo.grupos[info.grupo].push({ nome: info.nome, logo: info.logo, url: l });
                info = null;
            }
        }
        return res;
    }

    function carregarM3U(fonte, ok, erro) {
        if (listaM3U) { ok(listaM3U); return; }
        baixarTexto(fonte.url, function (txt) {
            if (String(txt).replace(/^\s+/, "").toUpperCase().indexOf("#EXTM3U") !== 0) {
                erro("O link não devolveu uma lista M3U válida.");
                return;
            }
            listaM3U = analisarM3U(txt);
            ok(listaM3U);
        }, erro);
    }

    /**************************************************************************/
    // MONTAGEM DAS TELAS DO MSX
    /**************************************************************************/
    function acaoConteudo(dataId) {
        return "content:request:interaction:" + dataId + "@" + PLUGIN_URL;
    }

    function telaMensagem(titulo, msg, mostrarConfig) {
        var itens = [{
            type: "default",
            layout: "0,0,12,2",
            color: "msx-glass",
            headline: titulo,
            text: msg
        }];
        if (mostrarConfig) {
            itens.push({
                type: "button",
                layout: "0,3,6,1",
                icon: "settings",
                label: "Configurar lista",
                action: acaoConteudo("config")
            });
        }
        itens.push({
            type: "button",
            layout: mostrarConfig ? "6,3,6,1" : "0,3,6,1",
            icon: "refresh",
            label: "Tentar de novo",
            action: "reload:content"
        });
        return { cache: false, type: "pages", headline: titulo, pages: [{ items: itens }] };
    }

    function telaSemConfig() {
        return telaMensagem("Lista não configurada",
            "Abra \"Configurar lista\" e informe o servidor, o usuário e a senha (ou o link M3U).", true);
    }

    function telaErro(msg) {
        return telaMensagem("Não deu certo", msg, true);
    }

    function telaCategorias(titulo, icone, categorias, prefixoId) {
        var itens = [];
        for (var i = 0; i < categorias.length; i++) {
            itens.push({
                label: categorias[i].nome,
                action: acaoConteudo(prefixoId + "-" + categorias[i].id)
            });
        }
        if (!itens.length) return telaMensagem(titulo, "Nenhuma categoria encontrada nesta lista.", true);
        return {
            cache: false,
            type: "list",
            headline: titulo + " {txt:msx-white-soft:(" + itens.length + " categorias)}",
            template: { type: "button", layout: "0,0,4,1", icon: icone, enumerate: false },
            items: itens
        };
    }

    function telaCanais(titulo, canais) {
        var itens = [];
        for (var i = 0; i < canais.length; i++) {
            var c = canais[i];
            itens.push({
                title: c.nome,
                titleFooter: c.nome,
                image: c.logo || null,
                imageFiller: "default",
                icon: c.logo ? null : "live-tv",
                playerLabel: c.nome,
                action: "video:" + c.url
            });
        }
        if (!itens.length) return telaMensagem(titulo, "Nenhum canal nesta categoria.", false);
        return {
            cache: false,
            type: "list",
            headline: titulo + " {txt:msx-white-soft:(" + itens.length + ")}",
            template: { type: "default", layout: "0,0,3,2", color: "msx-glass", imageFiller: "default", enumerate: true },
            items: itens
        };
    }

    function telaPosters(titulo, lista) {
        var itens = [];
        for (var i = 0; i < lista.length; i++) {
            var f = lista[i];
            var item = {
                title: f.nome,
                image: f.logo || null,
                imageFiller: "cover",
                icon: f.logo ? null : "movie"
            };
            if (f.acao) item.action = f.acao;
            else { item.playerLabel = f.nome; item.action = "video:" + f.url; }
            itens.push(item);
        }
        if (!itens.length) return telaMensagem(titulo, "Nada encontrado nesta categoria.", false);
        return {
            cache: false,
            type: "list",
            headline: titulo + " {txt:msx-white-soft:(" + itens.length + ")}",
            template: { type: "separate", layout: "0,0,2,4", color: "msx-glass", imageFiller: "cover", enumerate: true },
            items: itens
        };
    }

    function telaEpisodios(titulo, episodios) {
        var itens = [];
        for (var i = 0; i < episodios.length; i++) {
            var e = episodios[i];
            itens.push({
                label: e.nome,
                playerLabel: titulo + " - " + e.nome,
                action: "video:" + e.url
            });
        }
        if (!itens.length) return telaMensagem(titulo, "Esta série não tem episódios disponíveis.", false);
        return {
            cache: false,
            type: "list",
            headline: titulo,
            template: { type: "control", layout: "0,0,12,1", icon: "play-arrow", enumerate: false },
            items: itens
        };
    }

    /**************************************************************************/
    // TECLADO NA TELA (para digitar com o controle remoto)
    /**************************************************************************/
    var CAMPOS = {
        servidor: "Servidor (ex: http://painel.com:8080)",
        usuario: "Usuário",
        senha: "Senha",
        m3u: "Link M3U completo"
    };
    var teclado = { campo: null, valor: "", maiusculas: false };

    var LINHAS_TECLADO = [
        ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "-", "_"],
        ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p", ".", "/"],
        ["a", "s", "d", "f", "g", "h", "j", "k", "l", ":", "?", "="],
        ["z", "x", "c", "v", "b", "n", "m", "@", "&", "+", "!", "*"]
    ];

    function mascarar(campo, valor) {
        return valor === "" ? "{txt:msx-white-soft:(vazio)}" : valor;
    }

    function telaTeclado() {
        var itens = [];
        for (var y = 0; y < LINHAS_TECLADO.length; y++) {
            for (var x = 0; x < LINHAS_TECLADO[y].length; x++) {
                var ch = LINHAS_TECLADO[y][x];
                var mostra = teclado.maiusculas ? ch.toUpperCase() : ch;
                itens.push({
                    type: "button",
                    layout: x + "," + y + ",1,1",
                    label: mostra,
                    action: "interaction:commit",
                    data: { action: "kb:add:" + mostra }
                });
            }
        }
        itens.push({ type: "button", layout: "0,4,2,1", label: teclado.maiusculas ? "abc" : "ABC", action: "interaction:commit", data: { action: "kb:shift" } });
        itens.push({ type: "button", layout: "2,4,2,1", label: "http://", action: "interaction:commit", data: { action: "kb:add:http://" } });
        itens.push({ type: "button", layout: "4,4,2,1", label: ".com", action: "interaction:commit", data: { action: "kb:add:.com" } });
        itens.push({ type: "button", layout: "6,4,2,1", label: "{ico:space-bar}", action: "interaction:commit", data: { action: "kb:add: " } });
        itens.push({ type: "button", layout: "8,4,2,1", label: "{ico:backspace}", action: "interaction:commit", data: { action: "kb:del" } });
        itens.push({ type: "button", layout: "10,4,2,1", label: "Limpar", action: "interaction:commit", data: { action: "kb:clear" } });
        itens.push({ type: "button", layout: "0,5,4,1", icon: "close", label: "Cancelar", action: "back" });
        itens.push({ type: "button", layout: "4,5,8,1", icon: "check", label: "Salvar", action: "interaction:commit", data: { action: "kb:save" } });
        return {
            cache: false,
            type: "list",
            headline: CAMPOS[teclado.campo] + ": " + mascarar(teclado.campo, teclado.valor),
            pages: [{ items: itens }]
        };
    }

    function tratarTeclado(acao) {
        if (acao.indexOf("kb:add:") === 0) {
            if (teclado.valor.length < 300) teclado.valor += acao.substring(7);
        } else if (acao === "kb:del") {
            teclado.valor = teclado.valor.substring(0, Math.max(0, teclado.valor.length - 1));
        } else if (acao === "kb:clear") {
            teclado.valor = "";
        } else if (acao === "kb:shift") {
            teclado.maiusculas = !teclado.maiusculas;
        } else if (acao === "kb:save") {
            var cfg = lerConfig();
            cfg[teclado.campo] = teclado.valor.replace(/^\s+|\s+$/g, "");
            if (teclado.campo === "m3u") cfg.modo = "m3u";
            if (teclado.campo === "servidor" || teclado.campo === "usuario" || teclado.campo === "senha") cfg.modo = "xtream";
            salvarConfig(cfg);
            teclado.recarregando = false;
            TVXInteractionPlugin.executeAction("[back|reload:content]");
            return;
        }
        teclado.recarregando = true;
        TVXInteractionPlugin.executeAction("reload:content");
    }

    /**************************************************************************/
    // TELA DE CONFIGURAÇÃO
    /**************************************************************************/
    function itemCampo(campo, y, valor, ocultar) {
        var mostra = valor ? (ocultar ? new Array(Math.min(valor.length, 12) + 1).join("•") : valor) : "não informado";
        return {
            type: "control",
            layout: "0," + y + ",12,1",
            icon: campo === "senha" ? "lock" : (campo === "usuario" ? "person" : "dns"),
            label: CAMPOS[campo],
            extensionLabel: mostra.length > 40 ? mostra.substring(0, 37) + "..." : mostra,
            action: acaoConteudo("kb-" + campo)
        };
    }

    function telaConfig() {
        var cfg = lerConfig();
        var xtream = cfg.modo !== "m3u";
        var itens = [{
            type: "control",
            layout: "0,0,12,1",
            icon: "swap-horiz",
            label: "Tipo de lista",
            extensionLabel: xtream ? "Xtream (servidor + usuário + senha)" : "Link M3U",
            action: "interaction:commit",
            data: { action: "cfg:modo" }
        }];
        if (xtream) {
            itens.push(itemCampo("servidor", 1, cfg.servidor, false));
            itens.push(itemCampo("usuario", 2, cfg.usuario, false));
            itens.push(itemCampo("senha", 3, cfg.senha, true));
        } else {
            itens.push(itemCampo("m3u", 1, cfg.m3u, false));
        }
        itens.push({
            type: "control",
            layout: "0,4,12,1",
            icon: "live-tv",
            label: "Formato dos canais ao vivo",
            extensionLabel: cfg.formatoAoVivo === "ts" ? "TS (use se o HLS travar)" : "HLS / m3u8 (recomendado)",
            action: "interaction:commit",
            data: { action: "cfg:formato" }
        });
        itens.push({ type: "button", layout: "0,5,6,1", icon: "check-circle", label: "Testar conexão", action: "interaction:commit", data: { action: "cfg:testar" } });
        itens.push({ type: "button", layout: "6,5,6,1", icon: "delete", label: "Apagar configuração", action: "interaction:commit", data: { action: "cfg:apagar" } });
        return {
            cache: false,
            type: "pages",
            headline: "Configurar lista {txt:msx-white-soft:Vision Play " + VERSAO + "}",
            pages: [{ items: itens }]
        };
    }

    function testarConexao() {
        var fonte = fonteAtual();
        if (!fonte) { TVXInteractionPlugin.warn("Preencha a lista primeiro."); return; }
        TVXInteractionPlugin.info("Testando conexão...");
        if (fonte.tipo === "xtream") {
            baixarJSON(apiXtream(fonte), function (dados) {
                var ui = dados && dados.user_info;
                if (!ui || String(ui.auth) === "0") { TVXInteractionPlugin.error("Usuário ou senha recusados pelo servidor."); return; }
                var validade = "";
                if (ui.exp_date && !isNaN(parseInt(ui.exp_date, 10))) {
                    var d = new Date(parseInt(ui.exp_date, 10) * 1000);
                    validade = " Vence em " + ("0" + d.getDate()).slice(-2) + "/" + ("0" + (d.getMonth() + 1)).slice(-2) + "/" + d.getFullYear() + ".";
                }
                TVXInteractionPlugin.success("Conectado! Status: " + (ui.status || "ativo") + "." + validade);
            }, function (msg) { TVXInteractionPlugin.error(msg); });
        } else {
            limparCache();
            carregarM3U(fonte, function (l) {
                TVXInteractionPlugin.success("Lista carregada: " + l.live.ordem.length + " grupos de canais, " +
                    l.vod.ordem.length + " de filmes, " + l.series.ordem.length + " de séries.");
            }, function (msg) { TVXInteractionPlugin.error(msg); });
        }
    }

    function tratarConfig(acao) {
        var cfg = lerConfig();
        if (acao === "cfg:modo") {
            cfg.modo = cfg.modo === "m3u" ? "xtream" : "m3u";
            salvarConfig(cfg);
        } else if (acao === "cfg:formato") {
            cfg.formatoAoVivo = cfg.formatoAoVivo === "ts" ? "m3u8" : "ts";
            salvarConfig(cfg);
        } else if (acao === "cfg:apagar") {
            salvarConfig(configPadrao());
            TVXInteractionPlugin.info("Configuração apagada.");
        } else if (acao === "cfg:testar") {
            testarConexao();
            return;
        }
        TVXInteractionPlugin.executeAction("reload:content");
    }

    /**************************************************************************/
    // PEDIDOS DO MSX (cada tela é um dataId)
    /**************************************************************************/
    function menuPrincipal() {
        return {
            name: "Vision Play",
            version: VERSAO,
            headline: "Vision Play",
            menu: [{
                icon: "live-tv",
                label: "TV ao vivo",
                data: "request:interaction:live@" + PLUGIN_URL
            }, {
                icon: "movie",
                label: "Filmes",
                data: "request:interaction:vod@" + PLUGIN_URL
            }, {
                icon: "video-library",
                label: "Séries",
                data: "request:interaction:series@" + PLUGIN_URL
            }, {
                type: "separator"
            }, {
                icon: "settings",
                label: "Configurar lista",
                data: "request:interaction:config@" + PLUGIN_URL
            }]
        };
    }

    // Categorias (Xtream ou M3U)
    function pedirCategorias(tipo, callback) {
        var fonte = fonteAtual();
        if (!fonte) { callback(telaSemConfig()); return; }
        var titulos = { live: "TV ao vivo", vod: "Filmes", series: "Séries" };
        var icones = { live: "live-tv", vod: "movie", series: "video-library" };
        var acoesApi = { live: "get_live_categories", vod: "get_vod_categories", series: "get_series_categories" };
        var prefixos = { live: "livecat", vod: "vodcat", series: "sercat" };

        if (fonte.tipo === "xtream") {
            comCache("cat-" + tipo, function (ok, erro) {
                baixarJSON(apiXtream(fonte, acoesApi[tipo]), function (dados) {
                    var lista = comoLista(dados), cats = [];
                    for (var i = 0; i < lista.length; i++) {
                        cats.push({ id: String(lista[i].category_id), nome: String(lista[i].category_name || "Sem nome") });
                    }
                    ok(cats);
                }, erro);
            }, function (cats) {
                callback(telaCategorias(titulos[tipo], icones[tipo], cats, prefixos[tipo]));
            }, function (msg) { callback(telaErro(msg)); });
        } else {
            carregarM3U(fonte, function (l) {
                var grupo = l[tipo], cats = [];
                for (var i = 0; i < grupo.ordem.length; i++) cats.push({ id: String(i), nome: grupo.ordem[i] });
                callback(telaCategorias(titulos[tipo], icones[tipo], cats, prefixos[tipo]));
            }, function (msg) { callback(telaErro(msg)); });
        }
    }

    function nomeCategoria(tipo, id) {
        var lista = cache["cat-" + tipo];
        if (lista) for (var i = 0; i < lista.length; i++) if (lista[i].id === id) return lista[i].nome;
        return null;
    }

    function pedirItensCategoria(tipo, id, callback) {
        var fonte = fonteAtual();
        if (!fonte) { callback(telaSemConfig()); return; }

        if (fonte.tipo === "m3u") {
            carregarM3U(fonte, function (l) {
                var nome = l[tipo].ordem[parseInt(id, 10)];
                var itens = nome ? l[tipo].grupos[nome] : [];
                if (tipo === "live") callback(telaCanais(nome || "Canais", itens));
                else callback(telaPosters(nome || "Lista", itens));
            }, function (msg) { callback(telaErro(msg)); });
            return;
        }

        var acoes = { live: "get_live_streams", vod: "get_vod_streams", series: "get_series" };
        var titulo = nomeCategoria(tipo, id) || ({ live: "Canais", vod: "Filmes", series: "Séries" })[tipo];
        comCache("itens-" + tipo + "-" + id, function (ok, erro) {
            baixarJSON(apiXtream(fonte, acoes[tipo], "&category_id=" + encodeURIComponent(id)), function (dados) {
                ok(comoLista(dados));
            }, erro);
        }, function (lista) {
            var saida = [], i, s;
            if (tipo === "live") {
                for (i = 0; i < lista.length; i++) {
                    s = lista[i];
                    saida.push({ nome: String(s.name || "Canal"), logo: s.stream_icon || "", url: urlAoVivo(fonte, s.stream_id) });
                }
                callback(telaCanais(titulo, saida));
            } else if (tipo === "vod") {
                for (i = 0; i < lista.length; i++) {
                    s = lista[i];
                    saida.push({ nome: String(s.name || "Filme"), logo: s.stream_icon || "", url: urlFilme(fonte, s.stream_id, s.container_extension) });
                }
                callback(telaPosters(titulo, saida));
            } else {
                for (i = 0; i < lista.length; i++) {
                    s = lista[i];
                    saida.push({ nome: String(s.name || "Série"), logo: s.cover || "", acao: acaoConteudo("serie-" + s.series_id) });
                }
                callback(telaPosters(titulo, saida));
            }
        }, function (msg) { callback(telaErro(msg)); });
    }

    function pedirSerie(id, callback) {
        var fonte = fonteAtual();
        if (!fonte || fonte.tipo !== "xtream") { callback(telaSemConfig()); return; }
        comCache("serie-" + id, function (ok, erro) {
            baixarJSON(apiXtream(fonte, "get_series_info", "&series_id=" + encodeURIComponent(id)), ok, erro);
        }, function (dados) {
            var titulo = (dados && dados.info && dados.info.name) ? String(dados.info.name) : "Série";
            var temporadas = (dados && dados.episodes) || {};
            var chaves = [];
            for (var k in temporadas) if (temporadas.hasOwnProperty(k)) chaves.push(k);
            chaves.sort(function (a, b) { return parseInt(a, 10) - parseInt(b, 10); });
            var eps = [];
            for (var t = 0; t < chaves.length; t++) {
                var lista = comoLista(temporadas[chaves[t]]);
                for (var e = 0; e < lista.length; e++) {
                    var ep = lista[e];
                    var num = ep.episode_num != null ? ep.episode_num : (e + 1);
                    var nome = "T" + chaves[t] + " E" + num + (ep.title ? " - " + ep.title : "");
                    eps.push({ nome: nome, url: urlEpisodio(fonte, ep.id, ep.container_extension) });
                }
            }
            callback(telaEpisodios(titulo, eps));
        }, function (msg) { callback(telaErro(msg)); });
    }

    /**************************************************************************/
    // HANDLER DO MSX
    /**************************************************************************/
    function VisionPlayHandler() {
        this.init = function () { };
        this.ready = function () { };
        this.handleEvent = function () { };

        this.handleData = function (data) {
            var acao = data && data.data && data.data.action;
            if (!acao) return;
            if (acao.indexOf("kb:") === 0) tratarTeclado(acao);
            else if (acao.indexOf("cfg:") === 0) tratarConfig(acao);
        };

        this.handleRequest = function (dataId, data, callback) {
            try {
                if (dataId === "init") callback(menuPrincipal());
                else if (dataId === "live" || dataId === "vod" || dataId === "series") pedirCategorias(dataId, callback);
                else if (dataId.indexOf("livecat-") === 0) pedirItensCategoria("live", dataId.substring(8), callback);
                else if (dataId.indexOf("vodcat-") === 0) pedirItensCategoria("vod", dataId.substring(7), callback);
                else if (dataId.indexOf("sercat-") === 0) pedirItensCategoria("series", dataId.substring(7), callback);
                else if (dataId.indexOf("serie-") === 0) pedirSerie(dataId.substring(6), callback);
                else if (dataId === "config") callback(telaConfig());
                else if (dataId.indexOf("kb-") === 0) {
                    var campo = dataId.substring(3);
                    if (!CAMPOS[campo]) { callback(null); return; }
                    if (teclado.recarregando && teclado.campo === campo) {
                        teclado.recarregando = false;
                    } else {
                        teclado.campo = campo;
                        teclado.valor = lerConfig()[campo] || "";
                        teclado.maiusculas = false;
                    }
                    callback(telaTeclado());
                }
                else callback(null);
            } catch (e) {
                callback(telaErro("Erro interno: " + (e && e.message ? e.message : e)));
            }
        };
    }

    // Exposto só para testes fora do MSX
    window.VisionPlayMSX = {
        analisarM3U: analisarM3U,
        extrairXtreamDeM3U: extrairXtreamDeM3U,
        Handler: VisionPlayHandler,
        PLUGIN_URL: PLUGIN_URL
    };

    if (typeof TVXPluginTools !== "undefined" && typeof TVXInteractionPlugin !== "undefined") {
        TVXPluginTools.onReady(function () {
            TVXInteractionPlugin.setupHandler(new VisionPlayHandler());
            TVXInteractionPlugin.init();
        });
    }
})();
