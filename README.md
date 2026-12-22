# DUON — Sistema de demandas e portal do cliente

Painel interno da equipe DUON Company e DUON Studio e portal do cliente.

- `public/index.html` — o sistema (telas e regras de negócio)
- `src/shim.js` — ligação com o Firebase (login, banco de dados e arquivos). Gera `public/firebase-shim.js`.
- `firestore.rules` e `storage.rules` — quem pode ver e alterar o quê (financeiro só da dona)
- As alterações são feitas pelo Claude e publicadas automaticamente no Firebase a cada envio para `main`.
