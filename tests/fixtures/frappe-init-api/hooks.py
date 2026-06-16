app_name = "oms"

# Commented examples must not produce spurious handler edges
# doc_events = {
#     "*": {
#         "on_update": "method",
#     }
# }

doc_events = {
    "Widget": {
        "on_submit": "oms.services.api.create_order",
    }
}
