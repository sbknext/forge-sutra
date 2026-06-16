import frappe


@frappe.whitelist()
def create_order(**kwargs):
    return process_order(kwargs)


def process_order(payload):
    return payload
