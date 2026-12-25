FROM denoland/deno:bin AS deno

FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
COPY --from=deno /deno /usr/local/bin/deno
WORKDIR /srv
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY app app
RUN useradd --create-home web
USER web
EXPOSE 8000
# Trust the hosting proxy's X-Forwarded-For so the hourly limit counts visitors.
ENV FORWARDED_ALLOW_IPS=*
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
