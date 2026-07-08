# Imagen oficial de Playwright — ya incluye Chromium y todas sus dependencias
FROM mcr.microsoft.com/playwright:v1.56.0-jammy

WORKDIR /app

# Instalar dependencias Node
COPY package*.json ./
RUN npm install --omit=dev

# Copiar el resto del proyecto
COPY . .

EXPOSE 3000

CMD ["node", "server.js"]
