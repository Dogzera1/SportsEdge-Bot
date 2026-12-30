# Deploy do proxy SofaScore no Vercel

O Vercel consegue executar esta aplicação Django como uma função Python/WSGI.
Configure o diretório raiz do projeto Vercel como `Public-Sofascore-API/sofascore_service`.

## Variáveis de ambiente

Configure no projeto Vercel, para Production e Preview:

```text
DJANGO_SETTINGS_MODULE=config.settings.vercel
SECRET_KEY=<valor aleatório longo>
SOFASCORE_IMPERSONATE=chrome146
SOFASCORE_TIMEOUT=12
```

`SOFASCORE_PROXY_URL` é opcional e só deve ser definido se houver um proxy de saída autorizado. O SQLite e o cache ficam em memória/`/tmp`; são efêmeros e usados apenas para atender a função e o health check.

Depois do deploy, configure no bot:

```text
SOFASCORE_PROXY_BASE=https://<dominio-do-projeto>.vercel.app/api/v1/sofascore
```

Verifique `/healthz` e depois uma rota real, por exemplo:

```text
/api/v1/sofascore/schedule/basketball/2026-12-30/
/api/v1/sofascore/proxy/sport/basketball/scheduled-events/2026-12-30
```

Um `200` em `/healthz` confirma somente que a função Django iniciou. A rota de dados precisa retornar `200` e JSON com `events` para confirmar acesso ao SofaScore. O Vercel usa egress dinâmico por padrão; se o SofaScore responder `403`, o deploy está funcionando, mas o upstream está recusando a saída do Vercel. Nesse caso, use um egress/proxy autorizado que o upstream aceite.
