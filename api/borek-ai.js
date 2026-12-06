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

export default async function handler(req, res) {
    if (req.method !== 'POST') {
        return res.status(405).json({ error: 'Metoda není povolena' });
    }

    const apiKey = process.env.AI_MODEL_TOKEN;
    if (!apiKey) {
        return res.status(500).json({ error: 'API klíč není nastaven na serveru.' });
    }

    try {
        const { parts, systemPrompt, useJson } = req.body;

        // Frontend posílá text i fotky rovnou ve formátu, kterému Gemini rozumí
        const contentParts = (parts || []).map(p => {
            if (typeof p === 'string') return { text: p };
            if (p.text) return { text: p.text };
            if (p.inlineData) {
                return {
                    inline_data: {
                        mime_type: p.inlineData.mimeType,
                        data: p.inlineData.data
                    }
                };
            }
            return null;
        }).filter(Boolean);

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
