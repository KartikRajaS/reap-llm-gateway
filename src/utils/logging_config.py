"""Structured logging configuration for the Competitive Intel tool."""
import logging
import os


def configure_logging(level: str = None) -> logging.Logger:
    """Configure structured logging for REAP Competitive Intel."""
    log_level_name = (level or os.getenv("LOG_LEVEL", "INFO")).upper()
    log_level = getattr(logging, log_level_name, logging.INFO)

    logging.basicConfig(
        level=log_level,
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
    return logging.getLogger("reap.competitive_intel")
