"""Entry point: `python -m whenture_analytics nightly`."""

from __future__ import annotations

import argparse
import logging
import sys
from collections.abc import Sequence

import psycopg

from whenture_analytics import db, nightly

log = logging.getLogger("whenture_analytics")

EXIT_FAILED = 1
EXIT_CONFIG = 2
EXIT_LOCK_TIMEOUT = 3


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="whenture_analytics", description="Whenture analytics")
    commands = parser.add_subparsers(dest="command", required=True)
    nightly_parser = commands.add_parser(
        "nightly", help="refresh p25, month stats and window scores, then bump scores_version"
    )
    nightly_parser.add_argument(
        "--lock-timeout",
        type=float,
        default=db.DEFAULT_LOCK_TIMEOUT_SECONDS,
        metavar="SECONDS",
        help="how long to wait for the exclusive scraper lock (default: %(default)s)",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s level=%(levelname)s logger=%(name)s %(message)s",
        stream=sys.stderr,
    )
    if args.command == "nightly":
        lock_timeout: float = args.lock_timeout
        try:
            nightly.run(db.database_url(), lock_timeout)
        except db.ConfigError as error:
            log.error("configuration error: %s", error)
            return EXIT_CONFIG
        except db.LockTimeoutError as error:
            log.error("%s", error)
            return EXIT_LOCK_TIMEOUT
        except psycopg.Error as error:
            log.error("database error: %s", error)
            return EXIT_FAILED
        return 0
    return EXIT_CONFIG


if __name__ == "__main__":
    sys.exit(main())
