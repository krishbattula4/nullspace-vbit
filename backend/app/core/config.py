"""Application settings. Every value comes from the environment (see .env.example)."""
from functools import lru_cache
from typing import Self

from pydantic import Field, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    app_env: str = "development"

    postgres_user: str = "nullspace"
    postgres_password: str = "nullspace_dev_password"
    postgres_db: str = "nullspace"
    postgres_host: str = "localhost"
    postgres_port: int = 5432
    database_url: str | None = Field(
        default=None, description="Full SQLAlchemy URL; overrides the POSTGRES_* fields when set"
    )

    bcrypt_rounds: int = 12
    jwt_secret: str = "change-me"
    jwt_access_minutes: int = 15
    jwt_refresh_days: int = 30
    refresh_reuse_grace_seconds: int = Field(
        default=30,
        ge=0,
        description=(
            "Grace window in seconds during which a recently rotated refresh token "
            "can be retried; 0 disables the grace window."
        ),
    )
    cors_origins: str = "http://localhost:5173"
    media_dir: str = "./media"
    max_message_bytes: int = 65536

    # Hardening: rate limits, proxy trust, security headers, body sizes, WS expiry (P8.7)
    rate_limit_enabled: bool = True
    trusted_proxy_count: int = Field(default=0, ge=0)
    rate_limit_login_ip_count: int = Field(default=10, ge=1)
    rate_limit_login_ip_window: int = Field(default=60, ge=1)
    rate_limit_login_user_count: int = Field(default=10, ge=1)
    rate_limit_login_user_window: int = Field(default=900, ge=1)
    rate_limit_register_count: int = Field(default=20, ge=1)
    rate_limit_register_window: int = Field(default=3600, ge=1)
    rate_limit_refresh_count: int = Field(default=60, ge=1)
    rate_limit_refresh_window: int = Field(default=60, ge=1)
    rate_limit_search_count: int = Field(default=60, ge=1)
    rate_limit_search_window: int = Field(default=60, ge=1)
    rate_limit_bundle_target_count: int = Field(default=10, ge=1)
    rate_limit_bundle_target_window: int = Field(default=3600, ge=1)
    rate_limit_bundle_user_count: int = Field(default=60, ge=1)
    rate_limit_bundle_user_window: int = Field(default=3600, ge=1)
    rate_limit_ws_message_count: int = Field(default=30, ge=1)
    rate_limit_ws_message_window: int = Field(default=10, ge=1)
    rate_limit_audit_count: int = Field(default=20, ge=1)
    rate_limit_audit_window: int = Field(default=60, ge=1)

    enable_hsts: bool = False
    max_body_auth_bytes: int = Field(default=16 * 1024, ge=1)
    max_body_keys_bytes: int = Field(default=256 * 1024, ge=1)
    max_body_media_bytes: int = Field(default=6 * 1024 * 1024, ge=1)
    max_body_default_bytes: int = Field(default=1024 * 1024, ge=1)

    ws_enforce_token_expiry: bool = True
    ws_token_grace_seconds: int = Field(default=60, ge=0)

    @model_validator(mode="after")
    def validate_jwt_secret(self) -> Self:
        if self.app_env not in ("development", "test"):
            if len(self.jwt_secret) < 32 or self.jwt_secret == "change-me":
                raise ValueError(
                    "jwt_secret must be at least 32 characters and not 'change-me' "
                    f"in non-development environment '{self.app_env}'"
                )
        return self

    @model_validator(mode="after")
    def validate_cors_origins(self) -> Self:
        if self.app_env not in ("development", "test"):
            if any("*" in origin for origin in self.cors_origin_list):
                raise ValueError(
                    "cors_origins must not contain '*' "
                    f"in non-development environment '{self.app_env}'"
                )
        return self

    @property
    def sqlalchemy_url(self) -> str:
        if self.database_url:
            return self.database_url
        return (
            f"postgresql+asyncpg://{self.postgres_user}:{self.postgres_password}"
            f"@{self.postgres_host}:{self.postgres_port}/{self.postgres_db}"
        )

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]


@lru_cache
def get_settings() -> Settings:
    return Settings()
