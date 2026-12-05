"""Compatibility exports loaded lazily to avoid authoring/runtime import cycles."""

from importlib import import_module

_EXPORTS = {
    "DEFAULT_CANONICAL_CATALOG_PATH": (
        "src.core.check_items.canonical",
        "DEFAULT_CANONICAL_CATALOG_PATH",
    ),
    "CanonicalObservationCatalog": (
        "src.core.check_items.canonical",
        "CanonicalObservationCatalog",
    ),
    "CanonicalObservationDefinition": (
        "src.core.check_items.canonical",
        "CanonicalObservationDefinition",
    ),
    "load_canonical_catalog": ("src.core.check_items.canonical", "load_canonical_catalog"),
    "validate_check_item_catalog_contracts": (
        "src.core.check_items.canonical",
        "validate_check_item_catalog_contracts",
    ),
    "validate_check_item_contract": (
        "src.core.check_items.canonical",
        "validate_check_item_contract",
    ),
    "DEFAULT_CATALOG_PATH": ("src.core.check_items.catalog", "DEFAULT_CATALOG_PATH"),
    "CatalogConflictError": ("src.core.check_items.catalog", "CatalogConflictError"),
    "CheckItemCatalog": ("src.core.check_items.catalog", "CheckItemCatalog"),
    "CheckItemCatalogRepository": ("src.core.check_items.catalog", "CheckItemCatalogRepository"),
    "CheckItemDefinition": ("src.core.check_items.catalog", "CheckItemDefinition"),
    "CollectionCommand": ("src.core.check_items.catalog", "CollectionCommand"),
    "CollectionImplementation": ("src.core.check_items.catalog", "CollectionImplementation"),
    "build_check_item_definition": ("src.core.check_items.catalog", "build_check_item_definition"),
    "build_collection_implementation": (
        "src.core.check_items.catalog",
        "build_collection_implementation",
    ),
    "load_catalog": ("src.core.check_items.catalog", "load_catalog"),
    "load_catalog_defaults": ("src.core.check_items.catalog", "load_catalog_defaults"),
    "validate_check_item_definition": (
        "src.core.check_items.catalog",
        "validate_check_item_definition",
    ),
    "CanonicalRuleContextService": (
        "src.core.check_items.canonical_rule_context",
        "CanonicalRuleContextService",
    ),
    "build_canonical_rule_context": (
        "src.core.check_items.canonical_rule_context",
        "build_canonical_rule_context",
    ),
    "generate_canonical_rule_candidates": (
        "src.core.check_items.canonical_rule_context",
        "generate_canonical_rule_candidates",
    ),
    "CatalogGovernanceConflictError": (
        "src.core.check_items.catalog_governance",
        "CatalogGovernanceConflictError",
    ),
    "CheckItemCatalogGovernanceService": (
        "src.core.check_items.catalog_governance",
        "CheckItemCatalogGovernanceService",
    ),
    "CurrentStateEvaluationInput": (
        "src.core.check_items.current_state",
        "CurrentStateEvaluationInput",
    ),
    "CurrentStateEvaluationResult": (
        "src.core.check_items.current_state",
        "CurrentStateEvaluationResult",
    ),
    "CurrentStateEvaluationService": (
        "src.core.check_items.current_state",
        "CurrentStateEvaluationService",
    ),
    "CurrentStateFindingRepository": (
        "src.core.check_items.current_state",
        "CurrentStateFindingRepository",
    ),
    "DEFAULT_IDENTITY_POLICY_PATH": (
        "src.core.check_items.identity",
        "DEFAULT_IDENTITY_POLICY_PATH",
    ),
    "EntityIdentityDecision": ("src.core.check_items.identity", "EntityIdentityDecision"),
    "EntityIdentityPolicy": ("src.core.check_items.identity", "EntityIdentityPolicy"),
    "EntityIdentityPolicyRepository": (
        "src.core.check_items.identity",
        "EntityIdentityPolicyRepository",
    ),
    "load_entity_identity_policy": ("src.core.check_items.identity", "load_entity_identity_policy"),
    "normalize_entity_identity": ("src.core.check_items.identity", "normalize_entity_identity"),
    "CheckItemPresentation": ("src.core.check_items.presentation", "CheckItemPresentation"),
    "check_item_display_description": (
        "src.core.check_items.presentation",
        "check_item_display_description",
    ),
    "check_item_display_name": ("src.core.check_items.presentation", "check_item_display_name"),
    "supported_check_item_presentations": (
        "src.core.check_items.presentation",
        "supported_check_item_presentations",
    ),
    "PatrolProfileCheckItemRepository": (
        "src.core.check_items.profile",
        "PatrolProfileCheckItemRepository",
    ),
    "CheckItemImplementationResolver": (
        "src.core.check_items.resolver",
        "CheckItemImplementationResolver",
    ),
    "ImplementationDecision": ("src.core.check_items.resolver", "ImplementationDecision"),
    "ShadowCheckItemPlan": ("src.core.check_items.resolver", "ShadowCheckItemPlan"),
    "DEFAULT_TEXT_COMPARISON_PROFILE_PATH": (
        "src.core.check_items.text_comparison",
        "DEFAULT_TEXT_COMPARISON_PROFILE_PATH",
    ),
    "TextComparisonProfile": ("src.core.check_items.text_comparison", "TextComparisonProfile"),
    "TextComparisonProfileRepository": (
        "src.core.check_items.text_comparison",
        "TextComparisonProfileRepository",
    ),
    "TextComparisonResult": ("src.core.check_items.text_comparison", "TextComparisonResult"),
    "compare_text": ("src.core.check_items.text_comparison", "compare_text"),
    "load_text_comparison_profiles": (
        "src.core.check_items.text_comparison",
        "load_text_comparison_profiles",
    ),
}

__all__ = sorted(_EXPORTS.keys())


def __getattr__(name):
    target = _EXPORTS.get(name)
    if target is None:
        raise AttributeError(name)
    module, attribute = target
    value = getattr(import_module(module), attribute)
    globals()[name] = value
    return value
