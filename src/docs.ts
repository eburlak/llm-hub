import fs from 'node:fs';

const SCALAR_URL = 'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0/dist/browser/standalone.js';
const SWAGGER_UI_BASE = 'https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0';

/**
 * openapi.json с моделями этого хаба: псевдонимы и нужные модели попадают в примеры имени
 * модели, и в документации видно, что писать в `model`.
 */
export function buildOpenApiDocument({ aliases, models }: { aliases: string[]; models: string[] }): string {
    const document = JSON.parse(fs.readFileSync(new URL('../openapi.json', import.meta.url), 'utf8'));
    const names = [...aliases, ...models];
    if (names.length > 0) {
        document.components.schemas.ModelName.examples = names;
        document.components.schemas.ModelName.description += ` На этом хабе: ${names.map((name) => `\`${name}\``).join(', ')}. Что доступно именно вашему ключу - GET /v1/models.`;
    }
    return JSON.stringify(document);
}

// Облачные функции Scalar (Share, Generate SDK, Ask AI) выключены: они отправляют спецификацию
// на серверы Scalar. Телеметрия у него включена по умолчанию, тоже выключена.
// Скрипты с CDN закреплены версией и хешем SRI. При смене версии хеш пересчитать:
// curl -sL <адрес> | openssl dgst -sha384 -binary | openssl base64 -A
const PAGE_HEAD = `<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,">`;

export function getDocsPage(): string {
    return `<!DOCTYPE html>
<html lang="ru">
<head>
${PAGE_HEAD}
<title>llm-hub - API</title>
</head>
<body>
<div id="reference"></div>
<script src="${SCALAR_URL}" integrity="sha384-xe2T/vWpnA8/GyHv6E94/qAF/Ajwj9UzVI2Q5fRon0voFzu5RRIIc+3+XDsFp5zB" crossorigin="anonymous"></script>
<script>
Scalar.createApiReference('#reference', {
    url: '/openapi.json',
    title: 'llm-hub',
    withDefaultFonts: false,
    showDeveloperTools: 'never',
    agent: { disabled: true },
    telemetry: false,
    authentication: { preferredSecurityScheme: 'hubKey' },
});
</script>
</body>
</html>
`;
}

export function getSwaggerPage(): string {
    return `<!DOCTYPE html>
<html lang="ru">
<head>
${PAGE_HEAD}
<title>llm-hub - Swagger</title>
<link rel="stylesheet" href="${SWAGGER_UI_BASE}/swagger-ui.css" integrity="sha384-z/AtSaOHGn5MJ5auAHXUypohywlIWLBZo1jeGmhdpVIbCnFhxAH92cwdV41oyINc" crossorigin="anonymous">
</head>
<body>
<div id="swagger"></div>
<script src="${SWAGGER_UI_BASE}/swagger-ui-bundle.js" integrity="sha384-fUpRgC19yPykTqzdrUbdAg8NTiu16NEKf9U12J+IJWCg8/1mEI8f2+PEIz60Wyd+" crossorigin="anonymous"></script>
<script>
SwaggerUIBundle({ url: '/openapi.json', dom_id: '#swagger', deepLinking: true, displayRequestDuration: true });
</script>
</body>
</html>
`;
}
