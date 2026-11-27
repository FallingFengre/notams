FROM python:3.11-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    NOTAMS_DATA_DIR=/data \
    NOTAMS_HOST=0.0.0.0 \
    NOTAMS_PORT=5000 \
    NOTAMS_BROWSER_MODE=true \
    NOTAMS_NO_OPEN_BROWSER=1

WORKDIR /app

# Headless Firefox / Camoufox runtime shared libraries & CJK fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcairo-gobject2 \
    libcairo2 \
    libdbus-1-3 \
    libdbus-glib-1-2 \
    libdrm2 \
    libfontconfig1 \
    libfreetype6 \
    libgbm1 \
    libgdk-pixbuf-2.0-0 \
    libglib2.0-0 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libpangocairo-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb-shm0 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxrandr2 \
    libxrender1 \
    libxss1 \
    libxt6 \
    fonts-noto-cjk \
    && rm -rf /var/lib/apt/lists/*

# Install slimmed runtime Python dependencies (skipping desktop-only pywebview in container)
COPY requirements.txt /app/requirements.txt
RUN grep -vE '^(pywebview|pywin32)' /app/requirements.txt > /tmp/requirements.docker.txt \
    && pip install --upgrade pip \
    && pip install -r /tmp/requirements.docker.txt \
    && rm -f /tmp/requirements.docker.txt

# Pre-fetch Camoufox headless browser kernel during build so container works out-of-the-box
RUN python -m camoufox fetch

COPY . /app

RUN mkdir -p /data && cp /app/config.ini /data/config.ini

VOLUME ["/data"]
EXPOSE 5000

CMD ["python", "main.py"]
