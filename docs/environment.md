# Окружение MarketLab

Фундамент `foundation-v1.0`, зафиксирован 2026-12-10. Windows 11 Pro, сборка 10.0.26300, x64.

Инфраструктура, зависимости и версии инструментов меняются только при реальной необходимости: новая задача, уязвимость или найденная ошибка.

## Восстановление

```powershell
git clone https://github.com/vkt-codes/MarketLab
npm ci                            # ровно те версии, что в package-lock.json
npx playwright install chromium
npm run check                     # типы, линтер, Vitest, сборка, Playwright
npm run check:compose             # нужен запущенный Docker Desktop
npm run bench:response            # накладные расходы проверки ответов
```

В `package.json` версии записаны точно, без `^` и `~`; транзитивные зависимости закреплены в `package-lock.json`. Node.js ограничен диапазоном `>=26.15.0 <27`. `.gitattributes` задаёт окончания строк LF на всех машинах.

## Системные инструменты

| Инструмент | Версия |
|---|---|
| Node.js (LTS, `OpenJS.NodeJS.LTS`) | 26.15.0 |
| npm и npx (в составе Node.js) | 11.21.3 |
| Git for Windows | 2.55.0.windows.3 |
| Docker Desktop | 4.93.0 |
| Docker CLI / Engine | 29.8.1 / 29.8.1 |
| Docker Compose | v5.5.1 |
| WSL / ядро | 2.7.14.0 / 6.18.33.2-2 |
| Windows PowerShell | 5.1.26100.10248 |
| winget | 1.30.320 |
| VS Code | 1.149.1 |

Настройки машины, от которых зависит работа:

- политика выполнения PowerShell для текущего пользователя: `RemoteSigned`, иначе `npm.ps1` не запускается;
- существует папка `%APPDATA%\npm`, без неё `npm ls -g` падает.

## Зависимости проекта

| Пакет | Версия | Тип |
|---|---|---|
| fastify | 5.12.8 | runtime |
| @fastify/swagger | 9.9.6 | runtime |
| @fastify/swagger-ui | 6.1.5 | runtime |
| ws | 8.23.2 | runtime |
| typebox | 1.4.8 | runtime |
| @fastify/type-provider-typebox | 6.3.1 | runtime |
| react | 19.3.1 | runtime |
| react-dom | 19.3.1 | runtime |
| lightweight-charts | 5.4.0 | runtime |
| typescript | 6.0.3 | dev |
| typescript-eslint | 8.75.0 | dev |
| eslint | 10.16.0 | dev |
| @eslint/js | 10.0.1 | dev |
| vite | 8.4.2 | dev |
| @vitejs/plugin-react | 6.3.1 | dev |
| tailwindcss | 4.3.5 | dev |
| @tailwindcss/vite | 4.3.5 | dev |
| vitest | 5.1.2 | dev |
| @playwright/test | 1.65.2 | dev |
| @types/node | 26.6.12 | dev |
| @types/react | 19.3.3 | dev |
| @types/react-dom | 19.3.0 | dev |
| @types/ws | 8.18.2 | dev |

Браузер Playwright: Chromium 159.0.8154.6 (ревизия 1255), вместе с headless shell, FFmpeg 1013 и winldd 1007. Лежит в `%LOCALAPPDATA%\ms-playwright`, в lock-файл не входит и определяется версией Playwright.

## TypeScript

Решение: ветка 6.x, одна версия на проект. TypeScript 7 и параллельная установка двух версий не используются.

Версия закреплена: `typescript-eslint` 8.75.0 поддерживает `>=4.8.4 <6.1.0`, поэтому на новую минорную версию переходить только вместе с ним.

### VS Code

[.vscode/settings.json](../.vscode/settings.json) указывает на TypeScript из `node_modules`. VS Code не переключается на версию проекта без согласия: при первом открытии `.ts`-файла нужно разрешить использование версии рабочей области или выполнить команду **TypeScript: Select TypeScript Version → Use Workspace Version**.

Проверено 2026-12-10: оба процесса `tsserver` запущены из `node_modules/typescript/lib`, в журнале расширения TypeScript видно переключение со встроенного на проектный. Выбор хранится на этой машине: на другой его нужно сделать заново. Встроенный в VS Code 1.149.1 TypeScript сейчас тоже 6.0.3, но после обновления редактора версии могут разойтись.

### Линтер

`npm run lint` запускает ESLint с набором `recommendedTypeChecked` для `.ts` и `.tsx` ([eslint.config.js](../eslint.config.js)). Типы берутся из `tsconfig.json`, поэтому новый TypeScript-файл должен попадать в его `include`.

### Ограничения 6.x

Параметры, которые исчезнут в TypeScript 7, дают в 6.0.3 ошибку. Проверено: `target: es5`, `moduleResolution: node10`, `module: amd`, `baseUrl`, `downlevelIteration`, `esModuleInterop: false`, `alwaysStrict: false`. Ошибку можно временно отключить через `"ignoreDeprecations": "6.0"`; в проекте это не нужно и не используется.

Значения по умолчанию в 6.0.3 (проверено): `strict: true`, `types: []` — глобальные типы, например Node, перечисляются в `tsconfig.json` явно.

## Общие схемы backend и frontend: TypeBox

Решение: схемы и типы описываются один раз на TypeBox и используются с обеих сторон. Генерация типов из OpenAPI не применяется: `openapi-typescript` не установлен (требует TypeScript `^5.x`), `overrides`, `--force` и `--legacy-peer-deps` не используются.

Пакет называется `typebox` (ветка 1.x). Старый `@sinclair/typebox` не подключать: провайдер Fastify требует `typebox ^1.1.14`.

Пример: [схемы](../smoke/shared/schemas.ts), [сервер](../smoke/server.ts), [фронтенд](../smoke/web/main.tsx). Где схемы будут лежать в самом приложении, пока не решено.

- Тип берётся из схемы: `type Candle = Static<typeof CandleSchema>`.
- OpenAPI строит `@fastify/swagger` из тех же схем.
- Цены и объёмы в проверочных схемах — строки; правила в [architecture.md](architecture.md).
- Фронтенд проверяет данные через `Value.Check` из `typebox/value`. В проверочной сборке это добавило 40,96 КБ JavaScript (11,81 КБ в gzip). Если нужны только типы, достаточно `import type`.

### Проверка данных на сервере

Правила и ограничения описаны в [architecture.md](architecture.md). Валидатор Fastify по умолчанию (Ajv с приведением типов) не использовать: он без ошибки меняет `null` на `""` и обратно.

### Swagger

- спецификация выходит в OpenAPI 3.0.3; `Union([String, Null])` превращается в `nullable: true`;
- спецификация проверочного сервера прошла валидацию `@apidevtools/swagger-parser` (ставился во временную папку, в проект не добавлен);
- схемы встраиваются в каждый маршрут; общие `components` через `$ref` не настраивались и не проверялись.

## Docker Compose

Минимальный файл [smoke/compose.yaml](../smoke/compose.yaml): один сервис `hello-world`, образ зафиксирован по digest, сеть отключена. `npm run check:compose` поднимает его, дожидается кода 0 и удаляет контейнер. В `npm run check` не входит, чтобы остальные проверки не требовали Docker.

Образ уже был на машине; скачивание из реестра этой проверкой не покрыто.

## Последняя проверка

2026-12-10, перед тегом `foundation-v1.0`. Версии пакетов не менялись, в `package.json` убраны диапазоны.

| Проверка | Результат |
|---|---|
| `npm ci --engine-strict` | прошла |
| `npm run check`: типы, линтер, 398 тестов Vitest, сборка, 2 теста Playwright | прошла |
| Тесты на намеренно сломанных защитах | на каждой поломке есть падающий тест |
| `npm run bench:response` | измерено, цифры в [architecture.md](architecture.md#накладные-расходы) |
| `npm run check:compose` | код 0, контейнеров не осталось |
| TypeScript в VS Code | проектный, 6.0.3 (проверено ранее в тот же день) |
| `npm ls` | конфликтов нет |
| `npm audit` | уязвимостей не найдено |
| `force`, `legacy-peer-deps`, `overrides`, `.npmrc` | не используются |
| `package-lock.json` | после `npm ci` не меняется (SHA-256 начинается с `9173965DA7126375`) |
| Версии системных инструментов | совпадают с таблицей выше |
| Обычный PowerShell | `npm` и `npx` запускаются, политика `RemoteSigned` |
| Node.js выполняет TypeScript без сборки | да |
| Полный Chromium из Playwright | запускается |
| Спецификация OpenAPI проверочного сервера | прошла `@apidevtools/swagger-parser` |

Не проверялось: развёртывание на другой машине.
