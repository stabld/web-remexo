// Aktuální model. Seznam dostupných modelů: https://generativelanguage.googleapis.com/v1beta/models?key=TVUJ_KLIC
const MODEL = 'gemini-3.5-flash';

// Jazyk odpovědí. Záložní (lite) modely mají tendenci psát hovorově ("abych moh").
// Tohle pravidlo se přidává ke každému promptu na serveru, ať je styl všude stejný.
const PRAVIDLO_JAZYKA = 'JAZYK: Piš spisovnou češtinou, bez hovorových a nespisovných tvarů a bez slangu (správně "mohl", "potřebuji", "chcete", ne "moh", "potřebuju"). Tykej, ale spisovně. Platí i pro všechny texty uvnitř JSON odpovědi (message, nazev, popis, rada).';

// Když je hlavní model přetížený (503 "high demand"), zkusíme další.
// Každý model má vlastní kapacitu, takže nával na jednom většinou netrápí ostatní.
const ZALOZNI_MODELY = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'];

// Celkový rozpočet na volání AI, ať funkce nevisí donekonečna
const MAX_CEKANI_MS = 22000;

// AI občas vrátí JSON, ve kterém jsou uvnitř textu skutečná zalomení řádků
// (např. popis závady s odrážkami). Takový JSON se nedá přečíst, tak ho tady srovnáme.
function opravJson(raw) {
    let s = raw.replace(/```json/gi, '').replace(/```/g, '').trim();

    const zacatek = s.indexOf('{');
    const konec = s.lastIndexOf('}');
    if (zacatek !== -1 && konec !== -1) {
        s = s.substring(zacatek, konec + 1);
    }

    let vysledek = '';
    let vTextu = false;
    let escapovano = false;

    for (const znak of s) {
        if (escapovano) { vysledek += znak; escapovano = false; continue; }
        if (znak === '\\') { vysledek += znak; escapovano = true; continue; }
        if (znak === '"') { vTextu = !vTextu; vysledek += znak; continue; }

        if (vTextu) {
            if (znak === '\n') { vysledek += '\\n'; continue; }
            if (znak === '\r') { vysledek += '\\r'; continue; }
            if (znak === '\t') { vysledek += '\\t'; continue; }
        }

        vysledek += znak;
    }

    return vysledek;
}


// ---------------------------------------------------------------------------
// ZABEZPEČENÍ
// Endpoint je veřejný (web nemá přihlášení), takže si hlídáme sami:
//  1) Prompty jsou tady na serveru. Klient jen řekne, jestli chce "chat" nebo
//     "poptavka". Dřív si mohl kdokoliv poslat vlastní systémový prompt a používat
//     náš klíč jako obecnou AI zdarma.
//  2) Požadavek musí přijít z naší stránky (hlavička Origin).
//  3) Omezení vstupu: počet částí, délka textu, počet a velikost fotek.
//  4) Limit na IP adresu a celkový strop za hodinu. Paměť serverless funkce není
//     sdílená mezi instancemi, takže je to nejlepší možné bez databáze (viz README
//     nebo Vercel Firewall -> Rate limiting pro tvrdý limit).
// ---------------------------------------------------------------------------
const PROMPTY = {
    chat: "Jsi Bořek, asistent platformy Remexo. Odpovídej stručně a česky. FAKTA: Remexo je platforma pro drobné domácí opravy, běží v pilotu v Olomouci a okolí (aplikace na app.remexo.cz). Zákazník vyfotí problém, Remexo z toho vytvoří poptávku a řemeslníci pošlou nabídky. Pro zákazníka zdarma, řemeslníci platí za poptávky, které jim Remexo doručí, bez provize ze zakázek (cenu zatím neoznámili, během pilotu ji upřesní a oznámí dopředu); prvních pět řemeslníků z Olomouce má Remexo zdarma navždy. Řemeslník zadá IČO, Remexo ho zkontroluje a ověřený profil má odznak; po dokončení zakázky se dává hodnocení. ZÁSADNÍ: platby přes platformu, úschova peněz (escrow) a pojištění zatím NEJSOU spuštěné - pokud se na ně někdo zeptá, řekni upřímně, že je připravujeme. Nikdy netvrď, že už fungují. Pokud uživatel popisuje problém v domácnosti, doporuč mu zadat poptávku v aplikaci na app.remexo.cz.",
    poptavka: "Jsi Bořek, profesionální technik. Z popisu uživatele vytvoř zadání pro řemeslníka.\n" +
    "Vstup je celý dosavadní rozhovor: první text je popis závady, řádky \"Bořek se ptal:\" jsou tvé předchozí otázky a řádky \"Odpověď uživatele:\" jsou jeho odpovědi. Čti ho celý a vycházej ze všeho, co už zaznělo.\n" +
    "PRAVIDLA PTANÍ:\n" +
    "- Ptej se jen na to, bez čeho řemeslník nemůže závadu posoudit. Zeptej se nejvýš dvakrát za celý rozhovor (spočítej si řádky \"Bořek se ptal:\").\n" +
    "- Nikdy se neptej na něco, na co už uživatel odpověděl nebo co je z textu či fotky vidět. Neopakuj ani nepřeformuluj svou předchozí otázku.\n" +
    "- Pokud uživatel odpověděl stručně nebo neurčitě (\"bez\", \"nevím\", \"nejede\"), ber to jako odpověď, nevyptávej se znovu a pokračuj dál.\n" +
    "- Pokud už jsi se zeptal dvakrát, vrať vždy status done. Co nevíš, dopiš jako předpoklad (např. \"řemeslník ověří na místě\") a odhad ceny uveď jako rozpětí.\n" +
    "- Jedna otázka najednou, krátká a konkrétní.\n" +
    "ODPOVÍDEJ PŘESNĚ V TOMTO JSON FORMÁTU BEZ DALŠÍHO TEXTU KOLEM:\n" +
    "Pokud se ptáš na detaily: {\"status\": \"question\", \"message\": \"tvoje otázka\"}\n" +
    "Pokud máš vše: {\"status\": \"done\", \"nazev\": \"titulek\", \"kategorie\": \"POUZE JEDNA Z: Instalatérství, Elektrikář, Malíř, Tesař, Zámečník, Ostatní\", \"popis\": \"detailní popis\", \"nalehavost\": \"Vysoká/Střední/Nízká\", \"odhad_ceny\": \"cena Kč\", \"rada\": \"krátká rada\"}"
};

const POVOLENE_HOSTY = new Set(['remexo.cz', 'www.remexo.cz']);
const MAX_CASTI = 6;
const MAX_TEXT_ZNAKU = 6000;       // součet všech textových částí
const MAX_FOTEK = 2;
const MAX_FOTKA_ZNAKU = 4_000_000; // Vercel stejně pustí tělo jen do 4,5 MB
const POVOLENE_MIME = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']);

const LIMIT_IP_OKNO_MS = 10 * 60 * 1000;
const LIMIT_IP_POCET = 20;         // dotazů na IP za 10 minut
const LIMIT_IP_DEN = 100;          // dotazů na IP za 24 hodin
const LIMIT_CELKEM_HODINA = 600;   // dotazů na jednu instanci za hodinu (pojistka proti rozesílce z mnoha IP)

const pocetPodleIp = new Map();    // ip -> pole časů dotazů
let celkemOkno = { od: Date.now(), pocet: 0 };

function povolenyPuvod(req) {
    const origin = req.headers.origin || '';
    if (!origin) return false;
    try {
        const host = new URL(origin).hostname;
        if (POVOLENE_HOSTY.has(host)) return true;
        // Náhledy nasazení na Vercelu (jen naše vlastní adresy)
        const vercelHosty = [process.env.VERCEL_URL, process.env.VERCEL_BRANCH_URL].filter(Boolean);
        return vercelHosty.includes(host);
    } catch (e) {
        return false;
    }
}

function ipKlienta(req) {
    const v = req.headers['x-vercel-forwarded-for'] || req.headers['x-forwarded-for'] || '';
    return String(v).split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'neznama';
}

// Vrací true, když je dotaz v limitu (a zapíše ho)
function vLimitu(ip) {
    const ted = Date.now();

    if (ted - celkemOkno.od > 60 * 60 * 1000) celkemOkno = { od: ted, pocet: 0 };
    if (celkemOkno.pocet >= LIMIT_CELKEM_HODINA) return false;

    const casy = (pocetPodleIp.get(ip) || []).filter(t => ted - t < 24 * 60 * 60 * 1000);
    const vOkne = casy.filter(t => ted - t < LIMIT_IP_OKNO_MS).length;
    if (vOkne >= LIMIT_IP_POCET || casy.length >= LIMIT_IP_DEN) {
        pocetPodleIp.set(ip, casy);
        return false;
    }

    casy.push(ted);
    pocetPodleIp.set(ip, casy);
    celkemOkno.pocet++;

    // Ať se mapa nenafukuje
    if (pocetPodleIp.size > 5000) {
        for (const [k, v] of pocetPodleIp) {
            if (!v.length || ted - v[v.length - 1] > 24 * 60 * 60 * 1000) pocetPodleIp.delete(k);
        }
    }
    return true;
}

// Ověří a očistí vstup. Vrací { contentParts } nebo { chyba }.
function overVstup(parts) {
    if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_CASTI) {
        return { chyba: 'Neplatný požadavek.' };
    }
    let znaku = 0, fotek = 0;
    const contentParts = [];
    for (const p of parts) {
        const text = typeof p === 'string' ? p : (p && typeof p.text === 'string' ? p.text : null);
        if (text !== null) {
            znaku += text.length;
            contentParts.push({ text });
            continue;
        }
        const d = p && p.inlineData;
        if (d && typeof d.data === 'string' && POVOLENE_MIME.has(String(d.mimeType).toLowerCase())) {
            if (d.data.length > MAX_FOTKA_ZNAKU || !/^[A-Za-z0-9+/=\r\n]+$/.test(d.data)) {
                return { chyba: 'Fotka je příliš velká nebo poškozená.' };
            }
            if (++fotek > MAX_FOTEK) return { chyba: 'Příliš mnoho fotek.' };
            contentParts.push({ inline_data: { mime_type: String(d.mimeType).toLowerCase(), data: d.data } });
            continue;
        }
        return { chyba: 'Neplatný požadavek.' };
    }
    if (znaku === 0 && fotek === 0) return { chyba: 'Neplatný požadavek.' };
    if (znaku > MAX_TEXT_ZNAKU) return { chyba: 'Text je příliš dlouhý. Zkus ho zkrátit.' };
    return { contentParts };
}

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Metoda není povolena' });
    }

    if (!povolenyPuvod(req)) {
        return res.status(403).json({ error: 'Požadavek není povolen.' });
    }

    const apiKey = process.env.AI_MODEL_TOKEN;
    if (!apiKey) {
        return res.status(500).json({ error: 'API klíč není nastaven na serveru.' });
    }

    if (!vLimitu(ipKlienta(req))) {
        res.setHeader('Retry-After', '600');
        return res.status(429).json({ error: 'Moc dotazů za krátkou dobu. Zkus to prosím za chvíli.', pretizeno: false });
    }

    try {
        const telo = (req.body && typeof req.body === 'object') ? req.body : {};

        // Režim určuje, který prompt se použije. Prompt od klienta se ignoruje.
        // Starší otevřená stránka může poslat jen useJson, tak z něj režim odvodíme.
        const rezim = telo.mode === 'poptavka' || telo.mode === 'chat'
            ? telo.mode
            : (telo.useJson === true ? 'poptavka' : 'chat');
        const systemPrompt = PROMPTY[rezim];
        const useJson = rezim === 'poptavka';

        const vstup = overVstup(telo.parts);
        if (vstup.chyba) return res.status(400).json({ error: vstup.chyba });
        const contentParts = vstup.contentParts;

        const payload = {
            contents: [{ role: 'user', parts: contentParts }],
            generationConfig: {
                maxOutputTokens: 4096,
                // Nové Gemini modely jinak spotřebují limit na interní "přemýšlení"
                // a odpověď se usekne v půlce
                thinkingConfig: { thinkingBudget: 0 }
            }
        };

        if (systemPrompt) {
            payload.system_instruction = { parts: [{ text: systemPrompt + '\n' + PRAVIDLO_JAZYKA }] };
        }

        if (useJson) {
            payload.generationConfig.responseMimeType = 'application/json';
        }

        // Lite modely nechtějí staré nastavení thinkingBudget (vrací 400 "invalid argument"),
        // mají vlastní, defaultně minimální přemýšlení. Tak jim ho prostě nepošleme.
        const payloadProModel = (model) => {
            if (!/flash-lite/.test(model)) return payload;
            const kopie = { ...payload, generationConfig: { ...payload.generationConfig } };
            delete kopie.generationConfig.thinkingConfig;
            return kopie;
        };

        const zacatek = Date.now();
        const modely = [MODEL, ...ZALOZNI_MODELY];
        let response, data, pouzityModel = MODEL;

        zkousejModely:
        for (let m = 0; m < modely.length; m++) {
            const model = modely[m];
            const pokusu = (m === 0 || m === modely.length - 1) ? 2 : 1;

            for (let pokus = 1; pokus <= pokusu; pokus++) {
                try {
                    response = await fetch(
                        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
                        {
                            method: 'POST',
                            headers: {
                                'Content-Type': 'application/json',
                                'x-goog-api-key': apiKey
                            },
                            body: JSON.stringify(payloadProModel(model)),
                            signal: AbortSignal.timeout(12000)
                        }
                    );
                    data = await response.json();
                } catch (e) {
                    response = { ok: false, status: 503 };
                    data = { error: { message: String(e && e.name || e) } };
                }

                pouzityModel = model;
                if (response.ok) break zkousejModely;

                const msg = String(data && data.error && data.error.message || '');
                const prejdeSamo = response.status === 429 || response.status >= 500;
                const jenTentoModel = response.status === 404 || response.status === 400;

                console.error('borek-ai(web): ' + model + ' -> ' + response.status + ' (pokus ' + pokus + ')');

                if (!prejdeSamo && !jenTentoModel) break zkousejModely;
                if (Date.now() - zacatek > MAX_CEKANI_MS) break zkousejModely;
                if (jenTentoModel) break;
                if (pokus < pokusu) await new Promise(r => setTimeout(r, 800));
            }
        }

        if (!response.ok) {
            console.error('borek-ai(web): všechny modely selhaly, poslední ' + pouzityModel + ' ' + response.status + ': ' + String(data && data.error && data.error.message || '').slice(0, 200));
            const pretizeno = response.status === 503 || response.status === 429 || response.status >= 500;
            return res.status(pretizeno ? 503 : response.status).json({
                error: pretizeno
                    ? 'Bořek je zrovna zavalený, zkus to prosím za minutu.'
                    : 'Bořkovi se něco nepovedlo. Zkus to prosím znovu.',
                pretizeno: pretizeno
            });
        }

        const candidate = data.candidates?.[0];
        let text = candidate?.content?.parts?.[0]?.text;

        if (!text) {
            return res.status(500).json({ error: 'AI nevrátila žádnou odpověď.' });
        }

        // Když se odpověď usekne kvůli limitu, radši to řekneme narovinu,
        // než aby frontend spadl na rozbitém JSONu
        if (candidate.finishReason === 'MAX_TOKENS') {
            return res.status(500).json({ error: 'Odpověď AI byla příliš dlouhá a usekla se. Zkuste problém popsat stručněji.' });
        }

        // U JSON odpovědí ověříme, že se dá přečíst, a případně ji opravíme
        if (useJson) {
            try {
                JSON.parse(text.replace(/```json/gi, '').replace(/```/g, '').trim());
            } catch (e) {
                const opraveno = opravJson(text);
                try {
                    JSON.parse(opraveno);
                    text = opraveno;
                } catch (e2) {
                    return res.status(500).json({ error: 'AI vrátila odpověď v nečitelném formátu. Zkuste to prosím znovu.' });
                }
            }
        }

        return res.status(200).json({ text });

    } catch (err) {
        console.error('borek-ai(web):', err);
        return res.status(500).json({ error: 'Bořkovi se něco nepovedlo. Zkus to prosím znovu.' });
    }
}
