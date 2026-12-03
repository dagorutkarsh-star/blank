"""Paper-trading bot: simulated trades only, no broker connection, no real money."""

from .broker import PaperBroker
from .engine import PaperEngine, RiskConfig
from .strategy import MeanReversion, SMACrossover

__all__ = ["PaperBroker", "PaperEngine", "RiskConfig", "MeanReversion", "SMACrossover"]
