const fs = require('fs');
const path = require('path');
const https = require('https');

const CONTENT_DIR = path.join(__dirname, '../content/novelas');
const DATA_DIR = path.join(__dirname, '../data');
const DATA_FILE = path.join(DATA_DIR, 'ranking.json');

const CLOUDFLARE_API = 'api.cloudflare.com';
const API_TOKEN = process.env.CLOUDFLARE_ANALYTICS_TOKEN;
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID;

if (!API_TOKEN || !ACCOUNT_ID) {
  console.error('Faltan credenciales de Cloudflare (CLOUDFLARE_ANALYTICS_TOKEN, CLOUDFLARE_ACCOUNT_ID)');
  process.exit(1);
}

const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5000;
const BETWEEN_PERIODS_DELAY_MS = 1500;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeDecodePath(requestPath) {
  if (!requestPath) return '';
  try {
    return decodeURIComponent(requestPath);
  } catch {
    return requestPath;
  }
}

// 1. Obtener la lista de novelas reales
function getValidNovels() {
  const novels = {};
  const files = fs.readdirSync(CONTENT_DIR);

  for (const file of files) {
    if (!file.endsWith('.md') || file === '_index.md') continue;

    const content = fs.readFileSync(path.join(CONTENT_DIR, file), 'utf8');

    const linkMatch = content.match(/^link:\s*"?([^"\r\n]+)"?/m);
    const idMatch = content.match(/^novelId:\s*"?([^"\r\n]+)"?/m);
    const titleMatch = content.match(/^novelTitle:\s*"?([^"\r\n]+)"?/m);

    if (linkMatch && idMatch) {
      const link = linkMatch[1];
      const novelId = idMatch[1];
      const novelTitle = titleMatch ? titleMatch[1] : link;

      // Mapear por path esperado en Cloudflare.
      // Hugo genera rutas con y sin trailing slash, usualmente detectadas con trailing slash
      novels[`/novelas/${link}/`] = { novelId, novelTitle };
      novels[`/novelas/${link}`] = { novelId, novelTitle };
    }
  }
  return novels;
}

// 2. Ejecutar consulta GraphQL
function fetchCloudflareData(query, variables) {
  return new Promise((resolve, reject) => {
    const postData = JSON.stringify({ query, variables });

    const options = {
      hostname: CLOUDFLARE_API,
      path: '/client/v4/graphql',
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${API_TOKEN}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      }
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(new Error(`Invalid JSON response: ${data}`));
          }
        } else {
          reject(new Error(`API Error ${res.statusCode}: ${data}`));
        }
      });
    });

    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

// 3. Procesar datos de un periodo y calcular métricas de diagnóstico
function processPeriod(periodData, validNovels) {
  let totalVisits = 0;
  let maxSampleInterval = 1;
  const novelVisits = {};

  // Agrupar visitas por novelId (sumando si hay con y sin trailing slash o codificadas en URL)
  if (periodData && periodData.length > 0) {
    for (const item of periodData) {
      const rawPath = item.dimensions?.requestPath || item.dimensions?.metric || '';
      const decodedPath = safeDecodePath(rawPath);
      const matchedNovel = validNovels[rawPath] || validNovels[decodedPath];
      const sampleInterval = Number(item.avg?.sampleInterval) || 1;

      if (sampleInterval > maxSampleInterval) {
        maxSampleInterval = sampleInterval;
      }

      if (matchedNovel) {
        const novelId = matchedNovel.novelId;
        const visits = item.sum?.visits || 0;
        novelVisits[novelId] = (novelVisits[novelId] || 0) + visits;
        totalVisits += visits;
      }
    }
  }

  const result = [];

  // Extraer todos los IDs únicos de validNovels para incluirlos incluso si tienen 0 visitas
  const uniqueNovelIds = new Set(Object.values(validNovels).map((n) => n.novelId));

  for (const novelId of uniqueNovelIds) {
    const visits = novelVisits[novelId] || 0;
    const percentage = totalVisits > 0 ? (visits / totalVisits) * 100 : 0;

    // Obtener título para desempate
    const novelTitle = Object.values(validNovels).find((n) => n.novelId === novelId).novelTitle;

    result.push({
      novelId,
      percentage: Number(percentage.toFixed(1)),
      _title: novelTitle
    });
  }

  // Ordenar: Mayor porcentaje primero, luego por título alfabético
  result.sort((a, b) => {
    if (b.percentage !== a.percentage) {
      return b.percentage - a.percentage;
    }
    return a._title.localeCompare(b._title);
  });

  const activeNovels = Object.values(novelVisits).filter((v) => v > 0).length;

  return {
    ranking: result.map(({ _title, ...rest }) => rest),
    stats: {
      rowsCount: periodData ? periodData.length : 0,
      totalVisits,
      activeNovels,
      maxSampleInterval: Number(maxSampleInterval.toFixed(2))
    }
  };
}

// 4. Consultar un solo periodo con reintentos si llega vacío o con muestreo alto
async function fetchPeriodWithRetry(periodName, startDate, endDate, validNovels) {
  const query = `
    query GetPeriodRanking($accountTag: string!, $start: string!, $end: string!) {
      viewer {
        accounts(filter: {accountTag: $accountTag}) {
          rumPageloadEventsAdaptiveGroups(
            filter: {
              datetime_geq: $start,
              datetime_leq: $end,
              requestPath_like: "/novelas/%"
            },
            limit: 1000,
            orderBy: [sum_visits_DESC]
          ) {
            dimensions { requestPath }
            sum { visits }
            avg { sampleInterval }
          }
        }
      }
    }
  `;

  const variables = {
    accountTag: ACCOUNT_ID,
    start: startDate.toISOString(),
    end: endDate.toISOString()
  };

  let bestResult = null;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const data = await fetchCloudflareData(query, variables);

    if (data.errors) {
      throw new Error(`Errores GraphQL en ${periodName}: ${JSON.stringify(data.errors, null, 2)}`);
    }

    const accountData = data.data?.viewer?.accounts?.[0];
    if (!accountData) {
      throw new Error(`No se devolvió información para la cuenta en ${periodName}. Revisa el Account ID.`);
    }

    const rows = accountData.rumPageloadEventsAdaptiveGroups || [];
    const processed = processPeriod(rows, validNovels);
    const { rowsCount, totalVisits, activeNovels, maxSampleInterval } = processed.stats;

    console.log(
      `[${periodName}] intento ${attempt}/${MAX_ATTEMPTS}: filas=${rowsCount}, visitas=${totalVisits}, novelasConVisitas=${activeNovels}, sampleIntervalMax=${maxSampleInterval}`
    );

    const isBetter =
      !bestResult ||
      (totalVisits > 0 && bestResult.stats.totalVisits === 0) ||
      (totalVisits > 0 &&
        bestResult.stats.totalVisits > 0 &&
        (maxSampleInterval < bestResult.stats.maxSampleInterval ||
          (maxSampleInterval === bestResult.stats.maxSampleInterval &&
            activeNovels > bestResult.stats.activeNovels) ||
          (maxSampleInterval === bestResult.stats.maxSampleInterval &&
            activeNovels === bestResult.stats.activeNovels &&
            totalVisits > bestResult.stats.totalVisits)));

    if (isBetter) {
      bestResult = processed;
    }

    // Aceptar inmediatamente si hay visitas y no hubo muestreo adaptativo
    if (totalVisits > 0 && maxSampleInterval <= 1) {
      return processed;
    }

    if (attempt < MAX_ATTEMPTS) {
      console.warn(
        `[${periodName}] Respuesta vacía o muestreada (visitas=${totalVisits}, sampleIntervalMax=${maxSampleInterval}). Reintentando en ${RETRY_DELAY_MS / 1000}s...`
      );
      await sleep(RETRY_DELAY_MS);
    }
  }

  return bestResult;
}

// 5. Validar integridad antes de sobrescribir ranking.json
function validatePeriods(results) {
  const periodNames = ['days7', 'days21', 'days30'];

  for (const name of periodNames) {
    const { totalVisits, maxSampleInterval } = results[name].stats;
    if (totalVisits <= 0) {
      throw new Error(
        `Validación fallida: el periodo "${name}" devolvió 0 visitas (sampleIntervalMax=${maxSampleInterval}). Se aborta para no sobrescribir data/ranking.json con ceros.`
      );
    }
  }

  // Detectar degradación anómala (ej. days21 colapsado a 1 novela mientras days30 tiene tráfico variado)
  if (results.days30.stats.activeNovels >= 4 && results.days21.stats.activeNovels <= 1) {
    throw new Error(
      `Validación fallida: days21 devolvió solo ${results.days21.stats.activeNovels} novela con visitas frente a ${results.days30.stats.activeNovels} en days30. Se aborta para proteger data/ranking.json.`
    );
  }
}

async function main() {
  console.log('Iniciando actualización de ranking...');
  const validNovels = getValidNovels();
  console.log(`Encontradas ${new Set(Object.values(validNovels).map((n) => n.novelId)).size} novelas válidas.`);

  const end = new Date();
  const periodConfigs = [
    { name: 'days7', start: new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000) },
    { name: 'days21', start: new Date(end.getTime() - 21 * 24 * 60 * 60 * 1000) },
    { name: 'days30', start: new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000) }
  ];

  try {
    const results = {};

    for (let i = 0; i < periodConfigs.length; i++) {
      const { name, start } = periodConfigs[i];
      results[name] = await fetchPeriodWithRetry(name, start, end, validNovels);

      if (i < periodConfigs.length - 1) {
        await sleep(BETWEEN_PERIODS_DELAY_MS);
      }
    }

    validatePeriods(results);

    const rankingData = {
      updatedAt: new Date().toISOString(), // UTC timezone
      periods: {
        days7: results.days7.ranking,
        days21: results.days21.ranking,
        days30: results.days30.ranking
      }
    };

    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }

    fs.writeFileSync(DATA_FILE, JSON.stringify(rankingData, null, 2));
    console.log(`Ranking generado exitosamente en ${DATA_FILE}`);
  } catch (error) {
    console.error('Error obteniendo datos de Cloudflare:', error.message || error);
    process.exit(1);
  }
}

main();
