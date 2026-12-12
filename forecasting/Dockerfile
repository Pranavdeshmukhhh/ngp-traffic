FROM python:3.12-slim

WORKDIR /app

COPY forecasting/requirements-serve.txt ./forecasting/requirements-serve.txt
RUN pip install --no-cache-dir --index-url https://download.pytorch.org/whl/cpu "torch>=2.2,<3" \
  && pip install --no-cache-dir -r forecasting/requirements-serve.txt

RUN useradd --create-home --shell /bin/sh forecaster

COPY --chown=forecaster:forecaster config/cities/nagpur.json ./config/cities/nagpur.json
COPY --chown=forecaster:forecaster forecasting/__init__.py forecasting/graph.py forecasting/dataset.py forecasting/train_bench.py forecasting/serve.py ./forecasting/
COPY --chown=forecaster:forecaster forecasting/models ./forecasting/models
COPY --chown=forecaster:forecaster forecasting/results/benchmark_results.json ./forecasting/results/benchmark_results.json
COPY --chown=forecaster:forecaster forecasting/results/checkpoints/stgnn_road.pt ./forecasting/results/checkpoints/stgnn_road.pt

USER forecaster
ENV PYTHONUNBUFFERED=1
EXPOSE 8000

CMD ["uvicorn", "forecasting.serve:app", "--host", "0.0.0.0", "--port", "8000"]
