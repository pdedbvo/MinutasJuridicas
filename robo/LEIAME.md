# Agente Minutador

Todo dia às 13h, emite as minutas dos tickets do Jurídico que estão **Abertos** na Central de Serviços.

## O que ele faz em cada ticket
1. Lê o ticket e consulta o CNPJ na Receita (BrasilAPI).
2. Se faltar algo (CNPJ, empresa, modelo ou CNPJ não ativo), comenta a pendência e põe o ticket em **Aguardando informações**.
   Corrigido o ticket, é só voltar para **Aberta** que ele tenta de novo no dia seguinte.
3. Se estiver tudo certo, gera a minuta em PDF e DOCX com o mesmo código do site de Minutas, salva no SharePoint
   (pasta do ticket), registra o documento no site e comenta os links no ticket, que passa para **Em andamento**.
4. A Ana revisa, conclui o ticket e envia para assinatura no Clicksign.

Cada execução fica registrada em `logs/` e na coleção `robo_execucoes` do Firebase do site de Minutas.

## Instalação (uma vez, no PC da empresa)
1. Instale o Node.js (versão LTS).
2. Dê dois cliques em `instalar.bat`: instala as dependências e cria a tarefa "Agente Minutador" às 13h.
3. Copie `.env.exemplo` para `.env` e preencha os logins do agente.
4. Teste sem alterar nada: `npm run teste` (os arquivos saem em `saida/`). Para um ticket só: `node minutador.mjs --teste --ticket 123`.
