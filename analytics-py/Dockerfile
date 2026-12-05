FROM python:3.12-slim

WORKDIR /app/analytics-py
COPY requirements-collector.txt ./
RUN pip install --no-cache-dir -r requirements-collector.txt

RUN useradd --create-home --shell /bin/sh collector \
  && mkdir -p /app/analytics-py/data/parquet \
  && chown -R collector:collector /app/analytics-py

COPY --chown=collector:collector src ./src

USER collector
ENV PYTHONUNBUFFERED=1

CMD ["python", "src/telemetry_logger.py", "--api-url", "http://ngp-mobility:3000", "--interval-sec", "300"]
